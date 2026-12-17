"""Replay two EWC series missing their openers in R2. Never score target outcomes."""
import argparse
from datetime import datetime, timezone
from itertools import combinations
import json
from pathlib import Path
import subprocess

from audit_h3_expansion import PINS, digest, exact_profiles, index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_calibration_recovery import BRACKETS, PROFILE_PINS, calibration_rows
from review_h3_birmingham_build import archived_replay_receipt, pair_coverage
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_1118459 import PRIOR, REPORT_SHA as PREVIOUS_SHA
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned
from review_h3_tier1_calibration import MANIFEST, anchored_side, observe, other_windows, series_key
from run_h3_discovery import map_details

PARENT = (EVIDENCE / 's3-04-h3-ewc-1118459-calibration-extension.json', PREVIOUS_SHA)
SOURCES = (EVIDENCE / 's3-04-h3-ewc-openers-sources.json',
           '41cd12e849058268efcd9a5bfa3729ea85222f60035df71576ec28cc5197a8ca')
WORK = Path('.tools/h3-ewc-first-maps')
ACCEPT, HOLD = '1119025', '1119683'
TARGETS = {ACCEPT: ['8890179830', '8890268632'], HOLD: ['8892836635', '8892914077']}
VERSIONS = {ACCEPT: '6856', HOLD: '6857'}
EXTRA = '8889538949'
DONORS = ['8889452921', '8889513730', '8889524021', EXTRA]
REPORT_SHA = '9e708a28695cb75b9c46e158a2cec55a112d6a07c2d730d21fa3d844988ad766'


def group_for(bracket, sid, ids):
    membership = source_membership(bracket, ids, sid, check_score=True)
    require(membership['status'] == 'complete_map_list' and membership['bestOf'] == 2
            and membership['sourceMapIds'] == ids, 'Incomplete Valve BO2')
    info, = [v for v in bracket['series_infos'] if str(v['series_id']) == sid]
    return dict(series=sid, league='19785', seriesType=3, maps=ids, start=info['start_time'],
                teams=sorted([info['team_id_1'], info['team_id_2']]))


def archive_game(m, provider):
    raw, _ = archived_replay_receipt(m, 19785, archive_root=provider)
    return json.loads(raw)


def checked_header(mid, match, url, receipt, version, checked_at):
    header = captured_header(mid, match, receipt)
    require(receipt['url'] == url and header['serverBuild'] == version
            and int(match['completedAtUs']) < micros(header['fetchedAt']) <= micros(checked_at),
            'Wrong replay identity, time or build')
    return header['headerSha256']


def recover(group, archive, frozen, receipts, hashes, provider, selected):
    sid, ids = group['series'], group['maps']
    first, second = ids
    old = frozen[second]
    require(first not in archive and first not in frozen and old['pairedEligible']
            and old['nominalWindow'] == 'calibration' and old['seriesKey'] == series_key(sid)
            and {m for m, r in archive.items() if r['seriesId'] == sid} == {second}, 'Wrong R2 scope')
    control = archive_game(archive[second], provider)
    anchors = {control[side + '_team_id']: old['teamAId' if side == old['teamASide'] else 'teamBId']
               for side in ('radiant', 'dire')}
    games = [receipts['opendota-' + first + '.json'], control]
    targets, maps, proof = [], {}, {}
    lineup, end = None, 0
    for mid, game in zip(ids, games, strict=True):
        m, url = map_details(game, group, mid, dict(end=1784761200), 1788220800)
        if mid == second:
            require(all(archive[mid][k] == v for k, v in m.items()), 'Control differs from archive')
        m['receiptSha256'] = hashes['opendota-' + mid + '.json'] if mid == first else archive[mid]['receiptSha256']
        header = checked_header(mid, m, url, receipts[mid + '.json'], VERSIONS[sid], selected)
        require(game['game_mode'] == 2 and int(m['startedAtUs']) > end, 'Wrong mode or overlapping maps')
        side = anchored_side(anchors, game['radiant_team_id'], game['dire_team_id'])
        native = sorted(game['players'], key=lambda p: p['player_slot'])
        require(all(type(p['account_id']) is int and 0 < p['account_id'] < 4294967295 for p in native)
                and len({p['account_id'] for p in native}) == 10, 'Missing or duplicate account')
        members = {(game['radiant_team_id' if p['player_slot'] < 128 else 'dire_team_id'], p['account_id'])
                   for p in native}
        require(lineup is None or lineup == members, 'Review lineup change before reusing control')
        lineup, end = members, int(m['completedAtUs'])
        targets.append(dict(matchId=mid, startedAtUs=m['startedAtUs'], receipt=m['receiptSha256'], teamASide=side,
                            players=[[str(p['account_id']), p['hero_id']] for p in native]))
        proof[mid] = dict(openDota=m['receiptSha256'], header=header, teamASide=side)
        maps[mid] = m
    packet = dict(series=sid, targets=targets, selectedAt=selected)
    run = subprocess.run(['node', 'tools/research/recover-h3-ewc-h2.mjs', str(provider.parent)],
                         input=canonical(packet), capture_output=True, timeout=180, check=True)
    result = json.loads(run.stdout)
    require(result['series'] == sid and set(result['rows']) == set(ids), 'Incomplete H2')
    baseline = {}
    for mid, r in result['rows'].items():
        require(r['minimumPlayerMaps'] >= 5 and int(r['cutoffAtUs']) == group['start'] * 10**6
                and r['teamASide'] == proof[mid]['teamASide'], 'H2 coverage or cutoff differs')
        stamp = datetime.fromtimestamp(int(maps[mid]['startedAtUs']) // 10**6, timezone.utc)
        baseline[mid] = dict(seriesKey=series_key(sid), nominalWindow='calibration', teamASide=r['teamASide'],
                             startedAt=stamp.isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
                             inputs=r.pop('inputs'))
    return baseline, maps, dict(build=VERSIONS[sid], targets=proof, h2=result, excludedSibling=second)


def search_week(receipt, first, known_builds):
    """Count even unconfirmed matches for an upper bound. Never use these rows as feature history."""
    doc = json.loads(receipt['body'])
    rows = doc['rows']
    cutoff = int(first['startedAtUs']) // 10**6
    lower = cutoff - 7 * 86400
    require(digest(receipt['body'].encode()) == receipt['sha256']
            and len({r['match_id'] for r in rows}) == len(rows) == doc['rowCount'] == 108,
            'Incomplete weekly index')
    def pairs(side):
        return set(combinations(sorted(side), 2))
    radiant = pairs([p['heroId'] for p in first['players'] if p['slot'] < 128])
    matches = {}
    for r in rows:
        heroes = r['heroes']
        require(r['total'] == len(rows) and r['lobby_type'] == 1 and r['tier'] in ('professional', 'premium')
                and lower <= r['start_time'] < r['start_time'] + r['duration'] < cutoff
                and r['slots'] == SLOTS and len(set(heroes)) == len(heroes) == 10
                and all(type(h) is int and h > 0 for h in heroes), 'Weekly draft outside scope')
        if radiant & (pairs(heroes[:5]) | pairs(heroes[5:])):
            mid = r['match_id']
            matches[mid] = known_builds.get(mid)
    require(matches == {'8885974297': '6852'}, 'Review additional Radiant pairs')
    return dict(checkedMaps=len(rows), leagues=sorted({r['leagueid'] for r in rows}), startInclusive=lower,
                endExclusive=cutoff, radiantPairSources=matches, requiredBuild=VERSIONS[HOLD],
                fetchedAt=receipt['fetchedAt'], query=receipt['query'], complete90DayInventory=False)

def check_radiant_history(first, archive, builds):
    """Audit the full frozen lookback, independently of the shorter all-leagues search."""
    cutoff = int(first['startedAtUs'])
    pool = [m for m in historical_pool(archive, {}, build=None)
            if m['isPro'] is True and m['seriesId'] and m['seriesId'] != first['seriesId']
            and cutoff - 90 * 86400 * 10**6 <= int(m['startedAtUs']) < int(m['completedAtUs']) < cutoff]
    paired = [r['matchId'] for r in pool if pair_coverage([r], first)['radiantAlly']]
    known = {mid: builds[mid] for mid in paired if mid in builds}
    require(VERSIONS[HOLD] not in known.values(), 'Recheck newly confirmed Radiant source')
    return len(pool), len(paired), known


def evidence(archive, bracket, prior, manifest, provider, receipts, cutoff):
    builds, clocks, proof = {}, {}, {}
    for mid in DONORS:
        donor = archive[mid]
        sid = donor['seriesId']
        group = group_for(bracket, sid, prior['inventory'][sid]['maps'])
        game = archive_game(donor, provider)
        m, url = map_details(game, group, mid, dict(end=1784761200), 1788220800)
        require(mid in group['maps'] and mid in manifest['guardRequest'][sid] and sid != ACCEPT
                and all(donor[k] == v for k, v in m.items()) and game['game_mode'] == 2
                and donor['radiantWin'] is game['radiant_win'], 'Historical receipt mismatch')
        if mid == EXTRA:
            clock = clock_row(donor, receipts[f'stratz-{mid}.json'], earlier=True)
            require(micros(clock['fetchedAt']) <= micros(manifest['guard']['checkedAt']), 'Late receipt')
            header = checked_header(mid, donor, url, receipts[mid + '.json'], VERSIONS[ACCEPT],
                                    manifest['guard']['checkedAt'])
            p = dict(seriesId=sid, serverBuild=VERSIONS[ACCEPT], startedAtUs=m['startedAtUs'],
                     completedAtUs=m['completedAtUs'], header=header, **clock)
        else:
            p = prior['historyEvidence'][mid]
        require(p['serverBuild'] == VERSIONS[ACCEPT] and processed_before(p, cutoff)
                and all(p[k] == m[k] for k in ('seriesId', 'startedAtUs', 'completedAtUs')),
                'Wrong build or late donor')
        proof[mid], builds[mid] = p, p['serverBuild']
        clocks[mid] = {k: p[k] for k in ('parsedDateTime', 'statsDateTime')}
    return builds, clocks, proof


def join(parent, table, cutoff, proof):
    rows = table['rows']
    require(parent['featureOrder'] == table['orders'] and len(parent['rows']) == 38
            and [r['matchId'] for r in rows] == TARGETS[ACCEPT]
            and micros(rows[0]['startedAt']) == cutoff < micros(rows[1]['startedAt'])
            and all(r['seriesKey'] == series_key(ACCEPT) and r['window'] == 'calibration'
                    and r['serverBuild'] == VERSIONS[ACCEPT] and int(r['featureHistoryCutoffAtUs']) == cutoff
                    and r['historyIds'] == DONORS and len(r['inputs']) == 14 for r in rows), 'Invalid pair')
    for mid in DONORS:
        p = proof[mid]
        require(p['seriesId'] and p['seriesId'] != ACCEPT and p['serverBuild'] == VERSIONS[ACCEPT]
                and micros(rows[1]['startedAt']) - 90 * 86400 * 10**6 <= int(p['startedAtUs'])
                < int(p['completedAtUs']) < cutoff and processed_before(p, cutoff), 'Invalid history')
    combined = sorted(parent['rows'] + rows, key=lambda r: (r['startedAt'], r['matchId']))
    require(len(index(combined)) == 40 and len({r['seriesKey'] for r in combined}) == 20
            and not set(TARGETS[HOLD]).intersection(index(combined)), 'Duplicate or held map')
    return combined


def build(provider):
    manifest = read_pinned(*SOURCES)
    guard = manifest['guard']
    receipts = {name: read_pinned(WORK / name, sha) for name, sha in manifest['receipts'].items()}
    require(digest(PINS.read_bytes()) == manifest['sourcePinsSha256']
            and set(guard['eligible']) == manifest['guardRequest'].keys(), 'Wrong scope or guard')
    parent, prior = read_pinned(*PARENT), read_pinned(*PRIOR)
    require(guard['revisions'] >= prior['guard']['revisions']
            and micros(guard['checkedAt']) >= micros(prior['guard']['checkedAt']), 'Stale registry check')
    prev = read_pinned(*MANIFEST)
    sources = load_sources()
    archive, frozen = index(sources['history']['maps']), index(sources['h2']['rows'])
    validation = 's3-04-h3-dreamleague29-validation-extension.json'
    others, other_series = other_windows(sources, read_pinned(EVIDENCE / validation, prev['receipts'][validation]))
    path, sha = BRACKETS['19785']
    bracket = read_pinned(provider / path, sha)
    groups, review, targets, baseline = {}, {}, {}, {}
    for sid, ids in TARGETS.items():
        entry = prior['inventory'][sid]
        require(entry['maps'] == ids == manifest['guardRequest'][sid] and entry['exposureIndexes']
                and entry['status'] == 'missing_paired_h2' and not others.intersection(ids)
                and not {series_key(sid), 'opendota:' + sid}.intersection(other_series), 'Protected or changed scope')
        groups[sid] = group_for(bracket, sid, ids)
        base, games, review[sid] = recover(groups[sid], archive, frozen, receipts, manifest['receipts'],
                                           provider, guard['checkedAt'])
        targets.update(games)
        baseline.update(base)
    old = read_pinned(EVIDENCE / 's3-04-h3-ewc-six-bo2-calibration-extension.json', prior['inputs']['parent'])
    first = targets[TARGETS[HOLD][0]]
    weekly = receipts['pro-drafts-week.json']
    week = search_week(weekly, first, old['replayBuilds'])
    drafts = {r['match_id']: r for r in json.loads(weekly['body'])['rows']}
    for mid in [*week['radiantPairSources'], *TARGETS[ACCEPT], *DONORS]:
        r, m = drafts[mid], targets.get(mid) or archive[mid]
        require(r['series_id'] == m['seriesId'] and r['start_time'] * 10**6 == int(m['startedAtUs'])
                and list(zip(r['slots'], r['heroes'])) == sorted((p['slot'], p['heroId']) for p in m['players']),
                'Weekly index disagrees with source draft')
    reports = {name: read_pinned(EVIDENCE / name, pin) for name, pin in prev['receipts'].items()
               if name.startswith(('s3-04-h3-ewc-', 's3-04-h3-ti-'))}
    known, _ = observe(sources, reports)
    current = {mid: VERSIONS[sid] for sid, ids in TARGETS.items() for mid in ids}
    for mid, build in {**current, EXTRA: VERSIONS[ACCEPT], **prior['otherChecks']['boundaryHeaders']}.items():
        require(known.setdefault(mid, build) == build, 'Different build in prior report')
    require(check_radiant_history(first, archive, known) == (586, 37, week['radiantPairSources']),
            'Recheck changed 90-day history')
    cutoff = groups[ACCEPT]['start'] * 10**6
    builds, clocks, proof = evidence(archive, bracket, prior, manifest, provider, receipts, cutoff)
    pool = [archive[mid] for mid in DONORS]
    builds.update(dict.fromkeys(TARGETS[ACCEPT], VERSIONS[ACCEPT]))
    client = read_pinned(*PROFILE_PINS['6856'])['client']
    require(client['matches6852'] and client['resource'] == old['clientProfile']
            and max(micros(client[k]) for k in ('steamTrackingCommitAt', 'dotabuffCommitAt')) < cutoff,
            'Late or mismatched hero resource')
    names = {r['name']: r['id'] for key, cat in sources.items() if key.startswith('cat-') for r in cat.values()}
    profiles = exact_profiles(sources, names)
    profiles['6856'] = profiles['6852']

    def compute(rows):
        key = series_key(ACCEPT)
        ready, gaps, unknown, table = calibration_rows({key: groups[ACCEPT]}, {}, rows, {**archive, **targets},
                                                      builds, clocks, profiles, sources, pool)
        require(not gaps and not unknown and ready == {key: TARGETS[ACCEPT]}, 'Incomplete series')
        return table
    table = compute(baseline)
    reverse = compute({mid: dict(r, teamASide='dire' if r['teamASide'] == 'radiant' else 'radiant',
                                 inputs={k: -x for k, x in r['inputs'].items()}) for mid, r in baseline.items()})
    for r, swap in zip(table['rows'], reverse['rows'], strict=True):
        published, = [v['commit']['committer']['date'] for v in sources['refs'] if v['sha'] == r['catalogueRevision']]
        require(micros(published) < cutoff and r['matchId'] == swap['matchId']
                and all(abs(x+y) <= 1e-12 for x, y in zip(r['inputs'], swap['inputs'], strict=True)),
                'Late catalogue or team reversal differs')
    rows = join(parent, table, cutoff, proof)
    require(not coverage(pool[:-1], targets[TARGETS[ACCEPT][1]])['covered'], 'Revisit necessity of extra source')
    return dict(format='h3-ewc-openers-calibration-v1', scope=parent['scope'], previousCommon=parent['verifiedCommon'],
                verifiedCommon=dict(maps=40, wholeSeries=20), minimumMaps=50, remainingMaps=10,
                inputs=dict(parent=PREVIOUS_SHA, prior=PRIOR[1], manifest=SOURCES[1], bracket=sha,
                            heroProfile=PROFILE_PINS['6856'][1]), guard=guard, wholeRegistryInventoryVerified=False,
                historyAvailability=parent['historyAvailability'], recovered=review, historyEvidence=proof,
                h2PolicyForAddedRows='before_first_map_excluding_whole_series', frozenH2Changed=False,
                addedCalibrationMapIds=TARGETS[ACCEPT], heldSeries=HOLD, missingRadiantPair=week,
                featureOrder=table['orders'], rows=rows, independentDisposition='excluded_as_previously_exposed',
                targetOutcomesIncluded=False, strictEligibleMaps=0, trainingPerformed=False,
                independentEvaluation=False, labelBalanceChecked=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build(Path('../dotaanalitic/.tools'))
    require(fingerprint(result) == REPORT_SHA, 'Changed calibration revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(**result['verifiedCommon'], sha256=fingerprint(result))))
