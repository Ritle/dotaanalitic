"""Reproduce the 1win Essence II H3 calibration inventory without provider calls."""

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, inspect_history
from build_h3_development_tables import EVIDENCE
from plan_h3_series_requests import EVENTS
from plan_h3_wallachia7_history import joint_request
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import body, coverage
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_ti_calibration import replay_checks


PARENT = (EVIDENCE / 's3-04-h3-ti-1132426.json',
          'e7cb3b0ec6e4ab6397e036aa76e71c5cbc828bf58d45f0b30bc3151496501528')
EXPOSURE = ('pc2-essence-ii-recovered-exposure-20261123.json',
            'b827efee1f27a83877161a4000054889df027202c514f4c46a16a0c2c936611d')
BRACKET = ('pc2-essence-ii-valve-original-20261123.raw',
           'b714b2d48808a362fb7b78d0fe37c19ae4011d9f1f5ffb81a487026ae8e9d4b2')
LEAGUE, CORPUS_LEAGUE = '20009', '1786'
MATCH, OTHER = '8922789420', '8922795717'
MISSING_SERIES, PILOT = '1126129', '1126175'
MATCH_SHA = '9024c1ee53fea14e70988f96f0c6e9fceff0a46094f5d8a3b2c3d71057856540'
STRATZ_SHA = '6682e913001052913d565cb332cb34221e15a564071c7a6f3cf1c415eafe9779'
REPLAY_PINS = {
    '8922914090': ('6878', 'ff45b980d52d1e56ea901e01c87386d6aa6420c0a4216ca43c24ca31eb9f5cf4'),
    '8923000652': ('6878', 'ca002aa151b67b806e82cba18936433ea7ada13c08fc9f519da88e31f30f5bf9'),
    '8921245123': ('6872', 'd44d1d49702950d81f552a373cf45993f6e2738bd01d1b95e5451db0edd0f20b'),
    '8921343589': ('6872', '39e0f36da8aea50dcf62c917ae2f8d43c0be484f96adcd6359053f7d4c90bdb0'),
}


def series_inventory(event, baseline, bracket):
    rows = {}
    native = defaultdict(list)
    for row in bracket['series_infos']:
        native[str(row['series_id'])].append(row)
    for mid, row in event.items():
        target = baseline.get(mid, {})
        if target.get('nominalWindow') == 'calibration' and target['pairedEligible']:
            sid = row['seriesId']
            require(json.loads(target['seriesKey']) == ['opendota', sid], 'H2 series identity differs')
            rows.setdefault(sid, []).append(mid)
    result = {}
    for sid, ids in sorted(rows.items()):
        record, = native[sid]
        native_ids = list(map(str, record['match_ids']))
        require(record['series_type'] == 3 and len(native_ids) == len(set(native_ids)), 'Unexpected Valve format')
        target_ids = sorted(ids, key=lambda mid: int(event[mid]['startedAtUs']))
        result[sid] = dict(seriesId=sid, targetMapIds=target_ids, valveSeriesInfoMapIds=native_ids,
                           missingFromH2=sorted(set(native_ids) - set(target_ids)),
                           extraInH2=sorted(set(target_ids) - set(native_ids)),
                           existingMembership=source_membership(bracket, target_ids, sid, check_score=True))
    return result, native


def verify_bo2_completion(series, valve_info, maps, provider_root):
    teams = {valve_info['team_id_1'], valve_info['team_id_2']}
    require(len(teams) == 2, 'Valve team pair differs')
    end = 0
    receipts = {}
    for mid in series['targetMapIds']:
        raw, _ = archived_replay_receipt(maps[mid], int(LEAGUE), archive_root=provider_root)
        row = json.loads(raw)
        start, duration = row['start_time'], row['duration']
        require(row['series_type'] == 3 and {row['radiant_team_id'], row['dire_team_id']} == teams
                and type(row['radiant_win']) is bool and type(start) is int and start >= end
                and type(duration) is int and duration > 0
                and int(maps[mid]['startedAtUs']) == start * 10**6
                and int(maps[mid]['completedAtUs']) == (start + duration) * 10**6, 'Completed map evidence differs')
        end = start + duration
        receipts[mid] = digest(raw)
    return dict(status='completed_native_bo2', openDotaPayloadSha256=receipts)


def same_event_screen(rows, event, native):
    # Exact two-map lists in series_infos are used here only for an upper bound.
    history_ids = set()
    for records in native.values():
        if len(records) != 1:
            continue
        record, = records
        ids = list(map(str, record.get('match_ids', [])))
        if record['series_type'] == 3 and len(set(ids)) == len(ids) == 2 and all(
                mid in event and event[mid]['seriesId'] == str(record['series_id']) for mid in ids):
            history_ids.update(ids)
    pool = historical_pool({mid: event[mid] for mid in sorted(history_ids)}, {}, build='unverified')
    candidates = []
    for sid, row in rows.items():
        targets = [event[mid] for mid in row['targetMapIds']]
        _, possible = inspect_history(targets[0], pool, {})
        stats = {target['matchId']: coverage(possible, target) for target in targets}
        row['optimisticSameEventCoverage'] = stats
        if row['targetMapIds'] == row['valveSeriesInfoMapIds'] and all(entry['covered'] for entry in stats.values()):
            candidates.append(sid)
    return candidates, pool


def missing_map_evidence(record, maps, provider_root, cache):
    source = read_pinned(cache / f'od-{MATCH}.json', MATCH_SHA)
    raw = json.loads(source['body'])
    require(source['url'] == f'https://api.opendota.com/api/matches/{MATCH}'
            and digest(source['body'].encode()) == source['bodySha256'], 'OpenDota source differs')
    previous, _ = archived_replay_receipt(maps[OTHER], int(LEAGUE), archive_root=provider_root)
    other = json.loads(previous)
    teams = {record['team_id_1'], record['team_id_2']}
    for expected, row in ((MATCH, raw), (OTHER, other)):
        require(str(row['match_id']) == expected and str(row['leagueid']) == LEAGUE
                and str(row['series_id']) == MISSING_SERIES and row['series_type'] == 3
                and {row['radiant_team_id'], row['dire_team_id']} == teams
                and type(row['duration']) is int and row['duration'] > 0, 'OpenDota series metadata differs')
    intervals = [(row['start_time'], row['start_time'] + row['duration']) for row in (raw, other)]
    overlap = min(end for _, end in intervals) - max(start for start, _ in intervals)
    require(overlap > 0, 'Maps no longer overlap')
    stratz = read_pinned(cache / f'stratz-{MATCH}.json', STRATZ_SHA)
    payload = body(stratz)
    require(stratz['url'] == 'https://api.stratz.com/graphql' and not payload.get('errors')
            and payload['data']['match'] is None, 'STRATZ match availability differs')
    def time(value):
        return datetime.fromtimestamp(value, timezone.utc).isoformat()
    return dict(seriesId=MISSING_SERIES, missingMapId=MATCH, comparedMapId=OTHER, overlapSeconds=overlap,
                intervals=[dict(matchId=mid, startedAt=time(start), endedAt=time(end))
                           for mid, (start, end) in zip((MATCH, OTHER), intervals)],
                openDotaReceiptSha256=MATCH_SHA, comparedOpenDotaPayloadSha256=digest(previous),
                stratzReceiptSha256=STRATZ_SHA, stratzMatchFound=False)


def build(archive_root, provider_root, cache):
    parent = read_pinned(*PARENT)
    pins = PINS.read_bytes()
    require(parent['inputs'][PINS.name] == digest(pins) and parent['strictEligibleMaps'] == 0,
            'Calibration baseline differs')
    specs = json.loads(pins)
    sources = {key: read_pinned(archive_root / specs[key]['path'], specs[key]['sha256'])
               for key in ('history', 'meta', 'h2')}
    require(not sources['h2']['independentTest'] and not sources['h2']['syntheticOnly'], 'Target cohort differs')
    events = read_pinned(*EVENTS)
    require(any(row['leagueId'] == CORPUS_LEAGUE and row['providerLeagueId'] == LEAGUE for row in events['events']),
            'League identity differs')
    exposure = read_pinned(cache / EXPOSURE[0], EXPOSURE[1])
    require(exposure['source']['sha256'] == BRACKET[1], 'Registry source differs')
    bracket = read_pinned(cache / BRACKET[0], BRACKET[1])
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    maps, meta = index(sources['history']['maps']), index(sources['meta'])
    event = {mid: row for mid, row in maps.items() if meta[mid]['leagueId'] == CORPUS_LEAGUE and row['isPro'] is True}
    rows, native = series_inventory(event, index(sources['h2']['rows']), bracket)
    candidates, pool = same_event_screen(rows, event, native)
    require(candidates == [PILOT] and rows[MISSING_SERIES]['missingFromH2'] == [MATCH], 'Archive coverage differs')

    targets = [maps[mid] for mid in rows[PILOT]['targetMapIds']]
    _, possible = inspect_history(targets[0], pool, {})
    options, minimum = joint_request(targets, [], possible)
    require(options == 1 and set(minimum) == {'8921245123', '8921343589'}, 'Minimum pilot history differs')
    headers = replay_checks(REPLAY_PINS, cache / 'replays', cache / 'direct-replays', maps, provider_root, league=LEAGUE)
    require(all((row['serverBuild'], row['receiptSha256']) == REPLAY_PINS[mid] for mid, row in headers.items()),
            'Replay evidence differs')
    build = headers[targets[0]['matchId']]['serverBuild']
    compatible = [row for row in possible if row['matchId'] not in headers or headers[row['matchId']]['serverBuild'] == build]
    compatible_coverage = {target['matchId']: coverage(compatible, target) for target in targets}
    require(all(row['pairs']['direAlly'] == 0 for row in compatible_coverage.values()), 'Pilot may still have coverage')
    exact = [row for row in rows.values() if not row['missingFromH2'] and not row['extraInH2']]
    complete = [row for row in rows.values() if row['existingMembership']['status'] == 'complete_map_list']
    require(len(rows) == 8 and len(exact) == 7 and not complete, 'Group-stage membership differs')
    for row in exact:
        require(len(row['targetMapIds']) == 2 and row['targetMapIds'] == row['valveSeriesInfoMapIds'],
                'Native best-of-two map list differs')
        row['nativeSeriesCompletion'] = verify_bo2_completion(row, native[row['seriesId']][0], maps, provider_root)
    return dict(format='h3-1win-essence-ii-calibration-inventory-v1', scope=parent['scope'], valveLeagueId=LEAGUE,
                observedSeries=len(rows), observedMaps=sum(len(row['targetMapIds']) for row in rows.values()),
                completedNativeBo2Series=len(exact), completeBracketSeries=len(complete), series=list(rows.values()),
                replayPilot=dict(seriesId=PILOT, minimumHistoryIds=minimum, headers=headers,
                                 optimisticCoverageAfterBuildCheck=compatible_coverage),
                missingMap=missing_map_evidence(native[MISSING_SERIES][0], maps, provider_root, cache),
                verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0, strictEligibleMaps=0,
                trainingPerformed=False, deployable=False,
                inputs={PARENT[0].name: PARENT[1], PINS.name: digest(pins), Path(EVENTS[0]).name: EVENTS[1],
                        EXPOSURE[0]: EXPOSURE[1], BRACKET[0]: BRACKET[1]})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.cache), indent=2, allow_nan=False))
