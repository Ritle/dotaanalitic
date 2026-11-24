"""Replay historical hero kill rates from the two previously selected EWC receipts."""
import argparse
import json
from collections import defaultdict
from pathlib import Path
from statistics import mean

from export_h3_pair_history import micros
from review_h3_birmingham_build import HEROES, HISTORY, read_pinned, require, save, sha
from review_h3_ewc_calibration import PLAN

CAPTURE = ('.tools/s304-dataset-capture-final.json', '40cf8e60752f0b7fd7dd304d1b4a1ebd04e85b2be2ff894d57daf89e2fc2d1d2')
BUILDS = ('docs/evidence/s3-04-h3-ewc-calibration-builds.json', '9ef00af6edfd3d4e05533489e6966e39f5b307e7a8968b5772420d1bdaedc6a9')
BUNDLE = Path('.tools/h3-ewc-kill-receipts-r1.json')
REPORT = Path('docs/evidence/s3-04-h3-ewc-kills.json')
SLOTS = set(range(5)) | set(range(128, 133))


def by_slot(rows, field):
    slots = {p[field]: p for p in rows}
    require(len(rows) == 10 and slots.keys() == SLOTS, 'Invalid map slots')
    return slots


def capture(ids):
    snapshot = read_pinned(*CAPTURE)
    links = {(r['playerId'], r['externalAccountId']) for r in snapshot['source']['identities']
             if r['provider'] == 'opendota' and r['status'] == 'verified'}
    rows = {}
    for mid in ids:
        draft, = (r for r in snapshot['heroes'] if r['matchId'] == mid)
        local = by_slot(draft['players'], 'player_slot')
        accounts = by_slot(draft['receiptPlayers'], 'player_slot')
        identities = []
        for slot in sorted(SLOTS):
            p, a = local[slot], accounts[slot]
            require(p['hero_id'] == a['hero_id'] and (p['player_id'], str(a['account_id'])) in links,
                    'Unverified historical identity')
            identities.append(dict(slot=slot, heroId=p['hero_id'], playerId=p['player_id'], accountId=str(a['account_id'])))
        path = Path('.tools/v1-historical-collection-20261106/store/records') / f'map-{mid}.json'
        obs = json.loads(path.read_bytes())['observation']
        require(obs['source']['payloadSha256'] == draft['sourceSha256'], 'Draft from another receipt')
        rows[mid] = dict(observation=obs, identities=identities)
    save(BUNDLE, dict(format='ewc-kill-receipts-v1', captureSha256=CAPTURE[1], maps=rows))


def source_map(mid, entry, frozen, league):
    obs = entry['observation']
    src, body = obs['source'], obs['rawBody']
    require(src['provider'] == 'opendota' and src['endpoint'] == '/matches/' + mid
            and sha(body.encode()) == src['payloadSha256'] == frozen['receiptSha256'], 'Wrong receipt')
    raw = json.loads(body)
    require(str(raw['match_id']) == mid and str(raw['series_id']) == frozen['seriesId']
            and str(raw['leagueid']) == str(league) and frozen['isPro'] is True, 'Wrong professional map')
    duration = raw['duration']
    require(type(duration) is int and duration > 0 and raw['start_time'] * 1000000 == int(frozen['startedAtUs'])
            and (raw['start_time'] + duration) * 1000000 == int(frozen['completedAtUs']), 'Map clock mismatch')
    known = micros(src['knownAt']) if src['knownAt'] is not None else None
    require(micros(src['fetchedAt']) == int(frozen['fetchedAtUs']) and
            (str(known) if known is not None else None) == frozen['knownAtUs'], 'Receipt clock mismatch')
    picks = by_slot(frozen['players'], 'slot')
    members = by_slot(raw['players'], 'player_slot')
    identities = by_slot(entry['identities'], 'slot')
    require(len({p['accountId'] for p in identities.values()}) == 10
            and len({p['playerId'] for p in identities.values()}) == 10, 'Duplicate player')
    players = []
    for slot, p in sorted(members.items()):
        identity = identities[slot]
        require(type(p.get('account_id')) is int and p['account_id'] > 0 and
                str(p['account_id']) == identity['accountId'] and
                p['hero_id'] == identity['heroId'] == picks[slot]['heroId'], 'Account, hero or slot mismatch')
        kills = p.get('kills')
        require(kills is None or type(kills) is int and 0 <= kills <= 32767, 'Invalid kill count')
        players.append(dict(**identity, kills=kills))
    return dict(matchId=mid, seriesId=frozen['seriesId'], startedAtUs=frozen['startedAtUs'],
                completedAtUs=frozen['completedAtUs'], durationSeconds=duration, source=src, players=players)


def summarize(priors, target, names, timely):
    cutoff = int(target['startedAtUs'])
    counts = defaultdict(list)
    require(len({m['matchId'] for m in priors}) == len(priors), 'Duplicate historical map')
    for m in priors:
        require(m['matchId'] != target['matchId'] and m['seriesId'] and target['seriesId']
                and m['seriesId'] != target['seriesId']
                and cutoff - 90 * 86400 * 1000000 <= int(m['startedAtUs']) < int(m['completedAtUs']) < cutoff,
                'Ineligible prior map')
        src = m['source']
        if timely and (src['knownAt'] is None or micros(src['knownAt']) >= cutoff or micros(src['fetchedAt']) >= cutoff):
            continue
        for p in m['players']:
            if p['kills'] is not None:
                counts[p['heroId']].append((m['matchId'], p['kills'], m['durationSeconds']))
    picks = by_slot(target['players'], 'slot')
    sides = {}
    for side, start in [('radiant', 0), ('dire', 128)]:
        rows, rates = [], []
        for slot in range(start, start + 5):
            hid = picks[slot]['heroId']
            obs = counts[hid]
            seconds = sum(r[2] for r in obs)
            kills = sum(r[1] for r in obs) if obs else None
            rate = 600 * kills / seconds if obs else None
            if rate is not None:
                rates.append(rate)
            rows.append(dict(slot=slot, heroId=hid, name=names[hid], priorMatchIds=[r[0] for r in obs],
                             n=len(obs), kills=kills, seconds=seconds, killsPer10=rate))
        sides[side] = dict(covered=len(rates), meanKillsPer10=mean(rates) if rates else None, heroes=rows)
    a, b = (side['meanKillsPer10'] for side in sides.values())
    return dict(**sides, radiantMinusDire=a-b if a is not None and b is not None else None)


def run(mode):
    plan = read_pinned(*PLAN)
    ids, targets = (plan['pilot'][k] for k in ('earlierMatchIds', 'targetMatchIds'))
    if mode == 'capture':
        capture(ids)
        return
    expected = json.loads(REPORT.read_bytes()) if mode == 'verify' else None
    digest = expected['bundleSha256'] if expected else sha(BUNDLE.read_bytes())
    bundle = read_pinned(BUNDLE, digest)
    require(bundle['format'] == 'ewc-kill-receipts-v1' and bundle['captureSha256'] == CAPTURE[1]
            and set(bundle['maps']) == set(ids), 'Wrong receipt set')
    builds = read_pinned(*BUILDS)
    require(builds['scope'] == 'exposed_development_only' and builds['planSha256'] == PLAN[1]
            and builds['historySha256'] == HISTORY[1] and set(builds['headers']) == set(ids + targets)
            and all(h['serverBuild'] == '6852' for h in builds['headers'].values()), 'Unexpected build cohort')
    history = read_pinned(*HISTORY)
    require(history['syntheticOnly'] is False, 'Synthetic input')
    maps = {r['matchId']: r for r in history['maps'] if r['matchId'] in ids + targets}
    names = {h['id']: h['localized_name'] for h in read_pinned(*HEROES)['heroes']}
    priors = [source_map(mid, bundle['maps'][mid], maps[mid], builds['providerLeagueId']) for mid in ids]
    results = [dict(matchId=mid, cutoffAtUs=maps[mid]['startedAtUs'], canonicalPatchId=maps[mid]['canonicalPatchId'],
                    retrospective=summarize(priors, maps[mid], names, False),
                    withTimelyReceipt=summarize(priors, maps[mid], names, True)) for mid in targets]
    public_priors = [{**m, 'verifiedAccounts': len(m['players']), 'players': [
        {key: p[key] for key in ('slot', 'heroId', 'kills')} for p in m['players']]} for m in priors]
    report = dict(format='h3-ewc-kill-coverage-v1', scope=builds['scope'], bundleSha256=digest,
                  buildReportSha256=BUILDS[1], historySha256=HISTORY[1], serverBuild='6852',
                  priorMaps=public_priors, targets=results, trainingPerformed=False, deployable=False)
    if mode == 'verify':
        require(expected == report, 'Kill coverage differs')
    else:
        save(REPORT, report)
    for r in results:
        print(r['matchId'], [(s, r['retrospective'][s]['covered'], r['withTimelyReceipt'][s]['covered'])
                            for s in ('radiant', 'dire')])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['capture', 'write', 'verify'])
    run(parser.parse_args().mode)
