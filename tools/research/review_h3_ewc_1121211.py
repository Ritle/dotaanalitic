"""Disprove necessary ally coverage before spending any STRATZ quota on EWC reserves."""
import argparse
from itertools import combinations
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, digest, index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_calibration_recovery import BRACKETS
from review_h3_1win_calibration import REPORT_SHA as PARENT
from review_h3_birmingham_build import archived_replay_receipt, pair_coverage
from review_h3_ewc_1118443 import replay_check, unpack
from review_h3_ewc_1121275 import BUILD, PACKET, PILOT, SERIES
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned
from review_h3_tier1_calibration import MANIFEST, other_windows, series_key

WORK = Path('.tools/h3-ewc-1121211-pc1')
PLAN = (Path('.tools/h3-ewc-1119295-pc1/pc2-replan.json'),
        '550a0bd312bbd56b45dd85a3c8ded5616cb036fc268df474b5427887d05a7c43')
GUARD = (Path('.tools/h3-1win-exposure-r1/after.json'),
         '5afc45544c7ae40f861028066cddcfa8d1e60237a682906dd368ab9d6d611241')
PAGE = '59924ab8eca205378959111789cee5ed856458db55662b2fd7b3a9c874a6efa4'
HEADERS = {
    '8900508749': '0658a69c9ca4ca9959676be1f8583cc147ff496259e17a1f6664f1c692b8be4b',
    '8900623530': '411e4af9cdb55a8b12cf97f6005f903ea0b275756a42b3989911ccb3d11d8cbe',
    '8896140998': 'f80e6e4078b531a2a17d43c56dcf25099f56730a727ea7698d998697d531c513',
    '8896380183': 'ac02779ea72ac8c636d68972bea9e7d3a6247b989b21939144d47921ecbc8542',
    '8899028080': '17c5967e89c610e0c8b2e041802082d7ce90e95705e681b4c7ae045212f4c057',
    '8896486914': '6ac364c9c8828aafc732c4f7b5288d0e92a2c2052fff6d290c7716911d14fe80',
}
CASES = {
    'provisionalSecond': ('1121211', ['8900508749', '8900623530'], 1, 'radiantAlly'),
    'additionalEwcReserve': ('1120911', ['8899028080', '8899120700'], 0, 'direAlly'),
}
END = 1784286301
SELECTED = '2026-12-17T15:03:43Z'
REPORT_SHA = '4ac54b180d93e8abf3788319aa9ac50188ead5364f90822bf2293a546d4ee07c'


def verified_page(receipt, maps):
    require(digest(receipt['body'].encode()) == receipt['sha256']
            and micros(receipt['fetchedAt']) <= micros(SELECTED), 'Unverified Explorer page')
    body = json.loads(receipt['body'])
    rows = body['rows']
    require(body['rowCount'] == len(rows) > 0 and all(r['total'] == len(rows) for r in rows)
            and len({r['match_id'] for r in rows}) == len(rows), 'Partial or duplicate page')
    pool = {}
    for r in rows:
        mid, sid = r['match_id'], r['series_id']
        start, stop = r['start_time'], r['start_time'] + r['duration']
        require(mid in maps and sid and sid not in ('0', CASES['provisionalSecond'][0])
                and mid not in CASES['provisionalSecond'][1] and r['leagueid'] == '19785'
                and r['tier'] in ('professional', 'premium') and r['lobby_type'] == 1 and r['game_mode'] == 2
                and END - 96 * 3600 <= start < stop < END and r['slots'] == SLOTS
                and len(set(r['heroes'])) == len(r['heroes']) == 10 and all(type(h) is int and h > 0 for h in r['heroes']),
                'Unreviewed map or malformed draft')
        m = maps[mid]
        require(m['isPro'] is True and m['seriesId'] == sid and int(m['startedAtUs']) == start * 10**6
                and int(m['completedAtUs']) == stop * 10**6
                and [(p['slot'], p['heroId']) for p in m['players']] == list(zip(SLOTS, r['heroes'], strict=True)),
                'Frozen history disagrees with Explorer')
        pool[mid] = m
    return pool


def missing_pair(pool, target, key, builds, cutoff):
    """Treat every unknown build as potentially usable. Never discard an untested alternative."""
    require(key in ('radiantAlly', 'direAlly') and builds.get(target['matchId']) == BUILD
            and cutoff <= int(target['startedAtUs']), 'Unverified target')
    selected = {p['heroId'] for p in target['players'] if (p['slot'] >= 128) == (key == 'direAlly')}
    require(len(selected) == 5, 'Invalid target side')
    matches = {}
    for mid, m in pool.items():
        require(m['matchId'] == mid and m['isPro'] is True and m['seriesId'] != target['seriesId'] and mid != target['matchId']
                and int(m['completedAtUs']) < cutoff, 'History crosses the series cutoff')
        pairs = set()
        for dire in (False, True):
            side = {p['heroId'] for p in m['players'] if (p['slot'] >= 128) == dire}
            pairs.update(combinations(sorted(side & selected), 2))
        require(len(pairs) == pair_coverage([m], target)[key], 'Ally counts differ')
        if pairs:
            build = builds.get(mid)
            require(isinstance(build, str) and build.isdecimal() and build != BUILD,
                    'Unresolved or matching build needs further review')
            matches[mid] = dict(seriesId=m['seriesId'], build=build, heroPairs=[list(p) for p in sorted(pairs)])
    require(matches, 'Expected historical pairs missing from page')
    return dict(mapId=target['matchId'], required=key, matches=matches, eligible=0)


def replay_builds(provider, maps):
    builds = {}
    for mid, sha in HEADERS.items():
        receipt = read_pinned(WORK / (mid + '.json'), sha)
        _, url = archived_replay_receipt(maps[mid], 19785, archive_root=provider)
        proof = captured_header(mid, maps[mid], receipt)
        span = re.fullmatch(rf'bytes 0-{LIMIT - 1}/(\d+)', receipt['contentRange'])
        require(proof['url'] == url and proof['httpStatus'] == 206 and span and int(span[1]) >= LIMIT
                and micros(proof['fetchedAt']) <= micros(SELECTED), 'Wrong replay source')
        builds[mid] = proof['serverBuild']
    # The second Spirit map already has a verified header in the 1121275 history packet.
    base = Path('.tools/h3-ewc-1121275-intake')
    pilot, packet = (read_pinned(base / name, sha) for name, sha in (PILOT, PACKET))
    rows = {r['mapId']: r for r in pilot['headers']}
    expected = {f'{mid}.json': r['replayReceiptSha256'] for mid, r in rows.items()}
    expected.update({f'stratz-{mid}.json': r['receiptSha256'] for mid, r in pilot['historicalProcessing'].items()})
    receipts = unpack(packet, expected, series_id=SERIES, pilot_sha=PILOT[1])
    mid = '8899120700'
    builds[mid] = replay_check(mid, maps[mid], receipts[mid + '.json'], rows[mid], provider, build=BUILD)['serverBuild']
    return builds

def build(provider=Path('../dotaanalitic/.tools')):
    parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', PARENT)
    plan, guard = read_pinned(*PLAN), read_pinned(*GUARD)
    sources = load_sources()
    maps, h2 = index(sources['history']['maps']), index(sources['h2']['rows'])
    name, sha = BRACKETS['19785']
    bracket = read_pinned(provider / name, sha)
    receipt = read_pinned(WORK / 'prior-96h.json', PAGE)
    pool = verified_page(receipt, maps)
    name = 's3-04-h3-dreamleague29-validation-extension.json'
    blocked, keys = other_windows(sources, read_pinned(EVIDENCE / name, read_pinned(*MANIFEST)['receipts'][name]))
    keys.update(r['seriesKey'] for r in parent['rows'])
    blocked.update(r['matchId'] for r in parent['rows'])
    known = guard['inventory']
    reviewed = set(pool).union(HEADERS)
    require(plan['inputs']['pc1-1win-calibration.json'] == PARENT
            and digest(PINS.read_bytes()) == parent['inputs']['sourcePins']
            and digest(''.join(guard['revisions']).encode()) == parent['guard']['revisionListSha256']
            and digest(canonical(guard['revisions']).rstrip()) == plan['exposure']['revisionListSha256']
            and reviewed <= set(known['mapIds'])
            and {maps[mid]['seriesId'] for mid in reviewed} <= set(known['openDotaSeriesIds']),
            'Unverified revision or previous exposure')
    builds = replay_builds(provider, maps)
    results = {}
    for key, (sid, ids, position, side) in CASES.items():
        proposal = plan[key]
        local = {mid for mid, m in maps.items() if m['seriesId'] == sid}
        membership = source_membership(bracket, local, sid, check_score=True)
        cutoff = int(maps[ids[0]]['startedAtUs'])
        info, = [s for s in bracket['series_infos'] if str(s['series_id']) == sid]
        require(membership['status'] == 'complete_map_list' and membership['bestOf'] == 3
                and info['start_time'] * 10**6 == micros(proposal['cutoffUtc']) == cutoff
                and membership['sourceMapIds'] == proposal['targetMapIds'] == ids and proposal['seriesId'] == sid
                and proposal['cutoffUs'] == cutoff and int(maps[ids[0]]['completedAtUs']) < int(maps[ids[1]]['startedAtUs'])
                and not local.intersection(blocked) and not {series_key(sid), 'opendota:' + sid}.intersection(keys),
                'Unexpected series membership, timing or partition')
        for mid in ids:
            m, row = maps[mid], h2[mid]
            raw, _ = archived_replay_receipt(m, 19785, archive_root=provider)
            native = json.loads(raw)
            slots = sorted((p['player_slot'], p['hero_id']) for p in native['players'])
            require(builds[mid] == BUILD and m['isPro'] is True and native['game_mode'] == 2 and native['lobby_type'] == 1
                    and native['start_time'] * 10**6 == int(m['startedAtUs'])
                    and slots == [(p['slot'], p['heroId']) for p in m['players']]
                    and [k for k, _ in slots] == SLOTS and len({v for _, v in slots}) == 10
                    and row['nominalWindow'] == 'calibration' and row['seriesKey'] == series_key(sid)
                    and row['pairedEligible'] is True and row['baselineEligible'] is True, 'Target or H2 mismatch')
        earlier = {mid: m for mid, m in pool.items() if int(m['completedAtUs']) < cutoff and m['seriesId'] != sid}
        require(all(r['historyIds'] == list(earlier) for r in proposal['upper']) and len(proposal['upper']) == len(ids),
                'Local history differs from PC2 search')
        gap = missing_pair(earlier, maps[ids[position]], side, builds, cutoff)
        results[sid] = dict(mapIds=ids, cutoffAt=proposal['cutoffUtc'], bestOf=membership['bestOf'],
                            frozenH2Maps=len(ids), earlierMaps=len(earlier), necessaryPairGap=gap,
                            status='deferred_missing_same_build_ally_history')
    return dict(format='h3-ewc-1121211-readiness-v1', scope=parent['scope'], series=results,
                selectedAt=SELECTED, headerBuilds=builds, targetBuild=BUILD,
                explorer=dict(startTimeInclusive=END - 96 * 3600, endTimeExclusive=END,
                              fetchedAt=receipt['fetchedAt'], rows=len(pool), leagues=['19785']),
                inputs=dict(parent=PARENT, sourcePins=parent['inputs']['sourcePins'], plan=PLAN[1], guard=GUARD[1],
                            bracket=sha, explorer=PAGE, headers=HEADERS, reusedPacket=PACKET[1], reusedPilot=PILOT[1]),
                verifiedCommon=parent['verifiedCommon'], remainingMaps=parent['remainingMaps'], calibrationMapsAdded=0,
                independentDisposition='excluded_as_previously_exposed', trainingPerformed=False,
                independentEvaluation=False, scoringPerformed=False, targetOutcomesIncluded=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(verifiedCommon=result['verifiedCommon'], sha256=REPORT_SHA)))
