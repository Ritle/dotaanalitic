"""Verify the decisive source for TI series 1132374 and plan the next archive check."""

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, inspect_history
from build_h3_development_tables import EVIDENCE, micros
from plan_h3_calibration_recovery import BRACKETS
from plan_h3_wallachia7_history import joint_request
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_ti_1132343 import BUILD, TIMELY
from review_h3_ti_calibration import LEAGUE, replay_checks


PARENT = (EVIDENCE / 's3-04-h3-ti-1132343.json',
          '0af39fdc05d3046bb20070e166e015ed231c20ff97918d4f7fc1281a0cbcaff3')
SERIES, NEXT_SERIES = '1132374', '1132426'
DONOR = '8955549026'
NEXT_TARGETS = ['8957527957', '8957749452', '8957890399']
CLOCK_SHA = '0874c980a7a9398c3a2001c2929f362f7d1c1fdced8d31be4491653d7e8ad4b6'
REPLAY_SHA = 'f2a8157c64aa9bdef01222c2fcc00b2357ab94af1c54d6a56c6cfd305c5f24bd'


def plan_next(maps, baseline, bracket, provider_root, clocks, builds, hint):
    members = defaultdict(set)
    for row in maps.values():
        members[row['seriesId']].add(row['matchId'])
    complete = {sid: proof['sourceMapIds'] for sid in members
                if (proof := source_membership(bracket, members[sid], sid, check_score=True))['status'] == 'complete_map_list'}
    key = json.dumps(['opendota', NEXT_SERIES], separators=(',', ':'))
    require(complete[NEXT_SERIES] == NEXT_TARGETS and all(baseline[mid]['seriesKey'] == key
                                                         and baseline[mid]['nominalWindow'] == 'calibration'
                                                         and baseline[mid]['pairedEligible'] for mid in NEXT_TARGETS),
            'Next series cohort differs')
    start = micros(hint['earliestArchiveAt'])
    event_ids = {mid for ids in complete.values() for mid in ids}
    pool = [row for row in historical_pool(maps, builds, build=BUILD)
            if row['matchId'] in event_ids and int(row['startedAtUs']) >= start]
    targets = [maps[mid] for mid in NEXT_TARGETS]
    cutoff = int(targets[0]['startedAtUs'])
    require(all(int(target['startedAtUs']) > cutoff for target in targets[1:]), 'Next series cutoff differs')
    timely, possible = inspect_history(targets[0], pool, clocks)
    for row in [*targets, *possible]:
        archived_replay_url(row, int(LEAGUE), archive_root=provider_root)
    known = [row for row in timely if builds.get(row['matchId']) == BUILD]
    candidates = [row for row in possible if row not in known]
    count, minimum = joint_request(targets, known, candidates, max_sources=4)
    essential = sorted(candidate['matchId'] for candidate in candidates
                       if any(not coverage([row for row in possible if row is not candidate], target)['covered']
                              for target in targets))
    require(len(possible) == 15 and count == 2 and len(minimum) == 4
            and essential == ['8955934230', '8957364447'], 'Next series archive coverage differs')
    return dict(seriesId=NEXT_SERIES, targetMapIds=NEXT_TARGETS,
                cutoffAt=datetime.fromtimestamp(cutoff // 10**6, timezone.utc).isoformat(),
                candidateHistoryIds=[row['matchId'] for row in possible], timelyHistoryIds=[row['matchId'] for row in known],
                minimumAdditionalHistoryOptions=count, minimumAdditionalHistoryIds=minimum, essentialSourceIds=essential)


def build(archive_root, provider_root, replay_cache, direct_cache, clock_cache):
    parent = read_pinned(*PARENT)
    pins = PINS.read_bytes()
    require(parent['inputs'][PINS.name] == digest(pins) and parent['strictEligibleMaps'] == 0,
            'Calibration baseline differs')
    earlier = parent['series'][SERIES]
    require(DONOR in earlier['essentialSourceIds'], 'Required source differs')
    source = json.loads(pins)
    maps = index(read_pinned(archive_root / source['history']['path'], source['history']['sha256'])['maps'])
    h2 = read_pinned(archive_root / source['h2']['path'], source['h2']['sha256'])
    require(h2['independentTest'] is False and h2['syntheticOnly'] is False, 'Target scope differs')
    targets = [maps[mid] for mid in earlier['targetMapIds']]
    prior = [maps[mid] for mid in earlier['candidateHistoryIdsAfter']]
    cutoff_at = earlier['cutoffAt']
    cutoff = micros(cutoff_at)
    require(all(row['seriesId'] == SERIES and row['isPro'] is True for row in targets)
            and cutoff == min(int(row['startedAtUs']) for row in targets)
            and all(row['seriesId'] != SERIES and row['isPro'] is True
                    and int(row['completedAtUs']) < cutoff for row in prior), 'Series cutoff differs')
    require(all(coverage(prior, target) == earlier['remainingPotentialCoverage'][target['matchId']]
                for target in targets), 'Previous archive coverage differs')

    version = parent['providerGameVersion']
    clock = clock_row(maps[DONOR], read_pinned(clock_cache / f'stratz-{DONOR}.json', CLOCK_SHA),
                      earlier=True, league=int(LEAGUE), version=version['id'])
    require(all(type(clock[key]) is int and clock[key] * 10**6 > cutoff
                for key in ('parsedDateTime', 'statsDateTime')), 'History processing time differs')
    replay = replay_checks([DONOR], replay_cache, direct_cache, maps, provider_root)[DONOR]
    require(replay['serverBuild'] == BUILD and replay['receiptSha256'] == REPLAY_SHA, 'Replay evidence differs')
    reduced = [row for row in prior if row['matchId'] != DONOR]
    estimates = {target['matchId']: coverage(reduced, target) for target in targets}
    require(len(prior) == 10 and len(reduced) == 9 and any(not row['covered'] for row in estimates.values()),
            'Remaining archive could still support the series')

    bracket_name, bracket_sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / bracket_name, bracket_sha)
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    clocks = {mid: {key: row[key] for key in ('parsedDateTime', 'statsDateTime')}
              for mid, row in {**parent['historicalClocks'], DONOR: clock}.items()}
    builds = {mid: row['serverBuild'] for mid, row in {**parent['headers'], DONOR: replay}.items()
              if row['serverBuild'] is not None}
    next_plan = plan_next(maps, index(h2['rows']), bracket, provider_root, clocks, builds, parent['archiveSearchHint'])
    require(next_plan['timelyHistoryIds'] == [TIMELY], 'Next series timely history differs')
    return dict(format='h3-ti-1132374-calibration-review-v1', scope=parent['scope'], seriesId=SERIES,
                cutoffAt=cutoff_at, targetMapIds=earlier['targetMapIds'], requiredSourceId=DONOR,
                requiredSourceReplay=replay, historicalClock=dict(receiptSha256=CLOCK_SHA, eligibleBeforeSeries=False, **clock),
                providerGameVersion=version, candidateHistoryIdsBefore=earlier['candidateHistoryIdsAfter'],
                candidateHistoryIdsAfter=[row['matchId'] for row in reduced], remainingPotentialCoverage=estimates,
                nextArchiveCheck=next_plan, targetBuildsChecked=0, verifiedCommon=parent['verifiedCommon'],
                calibrationMapsAdded=0, strictEligibleMaps=0, trainingPerformed=False, deployable=False,
                inputs={PARENT[0].name: PARENT[1], PINS.name: digest(pins), bracket_name: bracket_sha})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'direct_cache', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.direct_cache,
                           args.clock_cache), indent=2, allow_nan=False))
