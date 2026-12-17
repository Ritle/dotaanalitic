"""Verify the 1win 1127656 draft gap and screen earlier cross-event alternatives offline."""
import argparse
from collections import Counter
from itertools import combinations
import json
from pathlib import Path
import re

from audit_h3_expansion import digest, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_calibration import BRACKET, EXPLORER, LEAGUE, REPORT_SHA as PARENT
from review_h3_birmingham_build import pair_coverage
from review_h3_ewc_1121211 import GUARD, PLAN
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned
from review_h3_tier1_calibration import MANIFEST, other_windows, series_key

WORK = Path('.tools/h3-1win-1127656-pc1')
SID, IDS, BUILD = '1127656', ['8930545836', '8930664368'], '6884'
CUTOFF = 1785935752
SELECTED = '2026-12-17T15:37:10Z'
PC2 = '48aadbd6d007bb2708172636bfdd692dd1a15bf1c192b6e2032cc7f152079003'
FILES = {
    'guard.json': 'b5303cf06c3eab1911aa233fb711f8cfdd90ccaf635f4a3a998b56edd3c28406',
    'od-8924695153.json': '2878b33db5df8a1e10adc3d3f305e66c6076dd8219eae818f314d3bc55da5ca1',
    'od-8927998383.json': 'a784e4cc6fbd5de507918a39d071d25b1425821e6e7a651d1577161df3b3bb26',
    'od-8929260132.json': '4e0cff57ed312a6d4d4135667b06dc98bdfa02b1479127c332fc0136834a3205',
    'od-8930200713.json': 'c3251ccec8feaf1be008fd14c904660e482f727c68c9dcbf84565684363da4cd',
    'od-8930545836.json': 'd5208dd8ea943dfeeaef1eba86fd5635c35f5d33d69d6bff5a1dd3fbbc980a26',
    'od-8930664368.json': '6255e732d972ccdf31f1d199e8ee5d5bfa8be1691b81cdbc7368c077ed450233',
    'prior-96h.json': '40c8f002e61b7a593345a472cf8a4dc6f3e6cd3ede570340be4fa9c0eb504cd9',
    'stratz-8929260132.json': 'cd385150c81b102483b370bdedae980041636909edcb228b50493b8fdf060ad3',
    'stratz-8930200713.json': '7d464808b4736d30f0d576ba849867690478e8234317eeca8aeaa4b25888ccb3',
    'valve-8924695153.json': '2d0780fe7452881eb106a55b93bc87c5f014cc7f909b5e274261325c17f5f1ba',
    'valve-8927998383.json': 'd51c8b75c2bfaa518ad93e5fc14127c9c704a69239770f973d23e01881789d25',
    'valve-8929260132.json': 'e176a637870a9a8946e3e4604ab5a64c4f29c2624e82425d84da86f07d471dbc',
    'valve-8930200713.json': '4ba63400379a6f2eb1c78f549bfca6510649693c1d9851ee370f3a9e27fbf223',
    'valve-8930545836.json': 'b88ef63d1089931a432a390e52b1640668412a5eb24cd9a87e4f0fc1745996fb',
    'valve-8930664368.json': 'a41f0b97d61fee09448e887420d14b4a93a0425cd58c348f72490894d321166b',
}
REPORT_SHA = '491610ea346fcf1a23b9860734cc75b92de75c69280872899250f9e242c18656'


def receipt(name):
    return read_pinned(WORK / name, FILES[name])


def checked_page(page):
    require(digest(page['body'].encode()) == page['sha256'] and micros(page['fetchedAt']) <= micros(SELECTED),
            'Changed Explorer receipt')
    body = json.loads(page['body'])
    rows = body['rows']
    require(len(rows) == body['rowCount'] > 0 and all(r['total'] == len(rows) for r in rows),
            'Incomplete Explorer scan')
    pool = {}
    for row in rows:
        mid, sid = row['match_id'], row['series_id']
        start, end = row['start_time'], row['start_time'] + row['duration']
        heroes = row['heroes']
        require(mid not in pool and mid not in IDS and sid and sid not in ('0', SID)
                and row['tier'] in ('professional', 'premium') and row['game_mode'] == 2 and row['lobby_type'] == 1
                and CUTOFF-96*3600 <= start < end < CUTOFF and row['slots'] == SLOTS
                and len(set(heroes)) == len(heroes) == 10 and all(type(h) is int and h > 0 for h in heroes),
                'Unexpected history timing, series or draft')
        pool[mid] = dict(matchId=mid, seriesId=sid, leagueId=row['leagueid'], isPro=True,
                         startedAtUs=str(start * 10**6), completedAtUs=str(end * 10**6),
                         players=[dict(slot=k, heroId=h) for k, h in zip(SLOTS, heroes, strict=True)])
    return pool


def observed(mid, archived, history, *, targets=IDS, series=SID, selected=SELECTED, read=receipt):
    od = read(f'od-{mid}.json')
    source, raw = od['source'], od['rawBody']
    game = json.loads(raw)
    start, league = game['start_time'], str(game['leagueid'])
    players = sorted(game['players'], key=lambda p: p['player_slot'])
    require(source['provider'] == 'opendota' and source['endpoint'] == '/matches/' + mid
            and source['payloadSha256'] == digest(raw.encode()) and str(game['match_id']) == mid
            and micros(source['fetchedAt']) <= micros(selected) and game['lobby_type'] == 1 and game['game_mode'] == 2
            and archived['id'] == mid and archived['league'] == league and archived['tier'] == 'professional'
            and archived['start_time'] == start and archived['duration'] == game['duration'] > 0
            and [archived['radiant'], archived['dire']] == [str(game[k + '_team_id']) for k in ('radiant', 'dire')]
            and [[p['player_slot'], str(p['account_id'])] for p in players] == archived['players']
            and [p['player_slot'] for p in players] == SLOTS and len({p['hero_id'] for p in players}) == 10
            and all(type(p['hero_id']) is int and p['hero_id'] > 0 for p in players), 'Native match differs')
    m = dict(matchId=mid, seriesId=str(game['series_id']), leagueId=league, isPro=True,
             startedAtUs=str(start * 10**6), completedAtUs=str((start + game['duration']) * 10**6),
             players=[dict(slot=p['player_slot'], heroId=p['hero_id']) for p in players])
    if mid in targets:
        require(m['seriesId'] == series and league == LEAGUE and game['series_type'] == 1
                and all(type(p['account_id']) is int and 0 < p['account_id'] < 4294967295 for p in players)
                and len({p['account_id'] for p in players}) == 10, 'Wrong target lineup')
    else:
        require(m == history[mid], 'Earlier draft differs from Explorer')
    replay = read(f'valve-{mid}.json')
    proof = captured_header(mid, dict(receiptSha256=source['payloadSha256']), replay)
    span = re.fullmatch(rf'bytes 0-{LIMIT-1}/(\d+)', replay['contentRange'])
    locator = f"http://replay{game['cluster']}.valve.net/570/{mid}_{game['replay_salt']}.dem.bz2"
    require(span and int(span[1]) >= LIMIT and proof['httpStatus'] == 206 and proof['url'] == game['replay_url'] == locator
            and micros(source['fetchedAt']) <= micros(proof['fetchedAt']) <= micros(selected), 'Unbound replay')
    clock = None
    if mid not in targets and proof['serverBuild'] == BUILD:
        stats = read(f'stratz-{mid}.json')
        kills = [dict(p, kills=g['kills']) for p, g in zip(m['players'], players, strict=True)]
        clock = clock_row(dict(m, players=kills), stats, earlier=True, league=int(league), version=189)
        require(micros(clock['fetchedAt']) <= micros(selected), 'Future processing receipt')
    return m, proof['serverBuild'], clock


def rejected(mid, builds, clocks, cutoff):
    build = builds.get(mid)
    require(isinstance(build, str) and build.isdecimal(), 'Unverified alternative')
    if build != BUILD:
        return dict(build=build, reason='different_build')
    clock = clocks.get(mid)
    require(clock and all(type(clock.get(k)) is int for k in ('parsedDateTime', 'statsDateTime')),
            'Unverified processing time')
    require(not processed_before(clock, cutoff * 10**6), 'Timely source requires full review')
    return dict(build=build, reason='processed_too_late', **clock,
                delaySeconds=max(clock['parsedDateTime'], clock['statsDateTime']) - cutoff)


def radiant_gap(target, pool, builds, clocks):
    radiant = {p['heroId'] for p in target['players'] if p['slot'] < 128}
    require(len(radiant) == 5 and builds.get(target['matchId']) == BUILD, 'Unverified Radiant target')
    matches = {}
    for mid, m in pool.items():
        require(m['isPro'] is True and mid == m['matchId'] and m['seriesId'] != target['seriesId']
                and int(m['completedAtUs']) < CUTOFF * 10**6, 'History crosses the first map start')
        count = pair_coverage([m], target)['radiantAlly']
        if not count:
            continue
        pairs = []
        for dire in (False, True):
            side = {p['heroId'] for p in m['players'] if (p['slot'] >= 128) == dire}
            pairs.extend(list(pair) for pair in combinations(sorted(radiant & side), 2))
        require(len(pairs) == count, 'Mismatched ally coverage')
        matches[mid] = dict(leagueId=m['leagueId'], seriesId=m['seriesId'], heroPairs=pairs,
                            **rejected(mid, builds, clocks, CUTOFF))
    require(matches, 'Expected historical witnesses missing')
    return dict(target=target['matchId'], required='radiantAlly', matches=matches, eligible=0)


def inspect_reserve(pool, bracket):
    # Only draft availability. No labels, clocks or extrapolation from another server build.
    sid, ids = '1127423', ['8929260132', '8929364604']
    check = source_membership(bracket, {k for k, m in pool.items() if m['seriesId'] == sid}, sid, check_score=True)
    require(check['status'] == 'complete_map_list' and check['sourceMapIds'] == ids and check['bestOf'] == 3
            and all(pool[k]['leagueId'] == LEAGUE for k in ids)
            and int(pool[ids[0]]['completedAtUs']) < int(pool[ids[1]]['startedAtUs']),
            'Invalid reserve series')
    cutoff = int(pool[ids[0]]['startedAtUs'])
    earlier = {k: m for k, m in pool.items() if m['seriesId'] != sid and int(m['completedAtUs']) < cutoff
               and int(m['startedAtUs']) >= cutoff - 86400 * 10**6}
    requirements = {}
    for mid in ids:
        counts = {k: pair_coverage([m], pool[mid]) for k, m in earlier.items()}
        for side in ('radiantAlly', 'direAlly', 'opposing'):
            candidates = [k for k, c in counts.items() if c[side]]
            if len(candidates) == 1:
                requirements[mid + '/' + side] = candidates[0]
    required = sorted(set(requirements.values()))
    require(required and all(all(pair_coverage([earlier[m] for m in required], pool[t]).values()) for t in ids),
            'No complete minimal draft plan')
    return dict(seriesId=sid, mapIds=ids, cutoffAtUs=str(cutoff), lookbackHours=24, earlierMaps=len(earlier),
                singleSources=requirements, neededForPairs=required, status='drafts_only_unverified')

def build(provider=Path('../dotaanalitic/.tools')):
    parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', PARENT)
    plan = read_pinned(*PLAN)
    proposal = plan['lowConfidenceOneWinReserve']
    bracket = read_pinned(Path('.tools/h3-1win-20009') / BRACKET[0], BRACKET[1])
    check = source_membership(bracket, IDS, SID, check_score=True)
    info, = [s for s in bracket['series_infos'] if str(s['series_id']) == SID]
    require(str(bracket['info']['league_id']) == LEAGUE and check['status'] == 'complete_map_list'
            and check['sourceMapIds'] == proposal['mapIds'] == IDS and info['start_time'] == CUTOFF
            and check['bestOf'] == 3 and proposal['seriesId'] == SID and proposal['hypothesizedBuild'] == BUILD
            and plan['inputs']['pc1-1win-calibration.json'] == PARENT, 'Different candidate or parent')
    guard = receipt('guard.json')
    known = guard['inventory']
    require(known == read_pinned(*GUARD)['inventory']
            and digest(''.join(guard['revisions']).encode()) == parent['guard']['revisionListSha256']
            and digest(canonical(guard['revisions']).rstrip()) == plan['exposure']['revisionListSha256']
            and micros(guard['observedAt']) <= micros(SELECTED), 'Unverified exposure inventory')
    name = 's3-04-h3-dreamleague29-validation-extension.json'
    blocked, keys = other_windows(load_sources(), read_pinned(EVIDENCE / name, read_pinned(*MANIFEST)['receipts'][name]))
    blocked.update(r['matchId'] for r in parent['rows'])
    keys.update(r['seriesKey'] for r in parent['rows'])
    page = receipt('prior-96h.json')
    pool = checked_page(page)
    require(len(pool) == 72, 'Changed scan scope')
    reserve = inspect_reserve(pool, bracket)
    for sid, ids in [(SID, IDS), (reserve['seriesId'], reserve['mapIds'])]:
        require(set(ids) <= set(known['mapIds']) and sid in known['openDotaSeriesIds']
                and not blocked.intersection(ids) and not keys.intersection({series_key(sid), 'opendota:' + sid}),
                'Unreviewed or duplicate target')
    archive = read_pinned(provider / 'bo3-fresh-final/readback-s3-09-bo3-fresh-history-sources.json', EXPLORER)
    used = {name[3:-5] for name in FILES if name.startswith('od-')}
    original, = [p for p in archive['explorer'].values() if all(mid in p['body'] for mid in used)]
    require(digest(original['body'].encode()) == original['sha256'] and 'm.lobby_type=1' in original['query']
            and used <= set(known['mapIds']), 'Different archived source or unseen map')
    selected = [r for r in json.loads(original['body'])['rows'] if r['id'] in used]
    require(len(selected) == len(used) and {r['id'] for r in selected} == used, 'Missing or duplicate archived map')
    proofs = {r['id']: observed(r['id'], r, pool) for r in selected}
    builds = {mid: b for mid, (_, b, _) in proofs.items()}
    clocks = {mid: c for mid, (_, _, c) in proofs.items() if c}
    require(all(builds[mid] == BUILD for mid in IDS)
            and int(proofs[IDS[0]][0]['startedAtUs']) == CUTOFF*10**6
            and int(proofs[IDS[0]][0]['completedAtUs']) < int(proofs[IDS[1]][0]['startedAtUs'])
            and all({int(row['radiant']), int(row['dire'])} == {info['team_id_1'], info['team_id_2']}
                    for row in selected if row['id'] in IDS), 'Wrong map order, teams or builds')
    previous = read_pinned(Path('.tools/pc2-check-1217-1632') / (PC2+'.json'), PC2)
    mid = '8927232410'
    require(mid in previous['targetMapIds'] and previous['seriesId'] == pool[mid]['seriesId']
            and pool[mid]['leagueId'] == LEAGUE and mid in known['mapIds']
            and not previous['targetOutcomesIncluded'], 'Wrong previous header scope')
    builds[mid] = previous['h3']['targetReplayHeaders'][mid]['directoryVersion']
    gap = radiant_gap(proofs[IDS[1]][0], pool, builds, clocks)
    required = set.intersection(*(set(option) for option in proposal['minimumDonorSets']))
    require(required == set(proposal['mandatoryDonors']), 'Changed minimum history sets')
    history = {m: rejected(m, builds, clocks, CUTOFF) for m in sorted(required)}
    return dict(format='h3-1win-1127656-readiness-v1', scope=parent['scope'], seriesId=SID, mapIds=IDS,
                cutoffAtUs=str(CUTOFF * 10**6), selectedAt=SELECTED, targetBuild=BUILD,
                explorer=dict(lookbackHours=96, fetchedAt=page['fetchedAt'], rows=len(pool),
                              leagues=Counter(m['leagueId'] for m in pool.values())),
                requiredDonors=history, necessaryPairGap=gap, reserve=reserve, frozenH2Maps=proposal['frozenH2PairedMaps'],
                historicalSeriesIdsMissingFromGuard=sorted({pool[k]['seriesId'] for k in gap['matches']}
                                                           - set(known['openDotaSeriesIds'])),
                inputs=dict(parent=PARENT, plan=PLAN[1], bracket=BRACKET[1], explorer=EXPLORER,
                            archivedPage=original['sha256'], previousPC2=PC2, receipts=FILES),
                verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0, remainingMaps=parent['remainingMaps'],
                status='deferred_missing_timely_same_build_ally_history', trainingPerformed=False,
                independentDisposition='excluded_as_previously_exposed', independentEvaluation=False,
                scoringPerformed=False, targetOutcomesIncluded=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(status=result['status'], sha256=REPORT_SHA)))
