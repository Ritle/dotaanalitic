"""Verify the indispensable archive source for TI calibration series 1130622."""

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, inspect_history
from build_h3_development_tables import EVIDENCE, micros
from plan_h3_calibration_recovery import BRACKETS
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_ti_1130619 import PREVIOUS
from review_h3_ti_1130641 import REPORT_1130619
from review_h3_ti_1130665 import REPORT_1130641
from review_h3_ti_1130710 import PARENT as REPORT_1130669
from review_h3_ti_1130974 import PARENT as INITIAL
from review_h3_ti_calibration import ARCHIVES, LEAGUE, QUEUE, replay_checks, revision_hint


REPORT_1130665 = (EVIDENCE / 's3-04-h3-ti-1130665.json',
                  '2ab57f34d0c62af826c84e0da16b3bae81e77832aa8b9fd5ef73198bec280545')
PROOFS = (INITIAL, REPORT_1130669, PREVIOUS, REPORT_1130619, REPORT_1130641, REPORT_1130665)
SERIES = '1130622'
KEY = json.dumps(['opendota', SERIES], separators=(',', ':'))
TARGETS = ['8946563158', '8946649932']
DONOR = '8946343023'
BUILD = '6902'
CLOCK_SHA = '8977076fd348e2ebb314dd6f7912c197a32a340b7d79abaae4b7ee57c0f0a7c3'


def archive_evidence(plan):
    headers, clocks = {}, {}
    for pin in PROOFS:
        report = read_pinned(*pin)
        require(report['inputs'][QUEUE[0].name] == QUEUE[1] and report['scope'] == plan['scope'],
                'Archive evidence belongs to another cohort')
        for mid, header in report['headers'].items():
            require(headers.setdefault(mid, header) == header, 'Archive replay receipt differs')
        for mid, row in report.get('historicalClocks', {}).items():
            clock = {key: row[key] for key in ('parsedDateTime', 'statsDateTime')}
            require(clocks.setdefault(mid, clock) == clock, 'Archive clock evidence differs')
    return headers, clocks


def build(archive_root, provider_root, replay_cache, direct_cache, clock_cache):
    plan, parent = (read_pinned(*pin) for pin in (QUEUE, PREVIOUS))
    pins = PINS.read_bytes()
    require(plan['inputs'][PINS.name] == digest(pins) and parent['previousCommon'] == plan['verifiedCommon']
            and plan['strictEligibleMaps'] == parent['strictEligibleMaps'] == 0, 'Calibration baseline differs')
    sources = {key: read_pinned(archive_root / entry['path'], entry['sha256'])
               for key, entry in json.loads(pins).items() if key in ('history', 'h2')}
    maps, baseline = index(sources['history']['maps']), index(sources['h2']['rows'])
    require(sources['h2']['independentTest'] is False and sources['h2']['syntheticOnly'] is False
            and all(baseline[mid]['seriesKey'] == KEY and baseline[mid]['nominalWindow'] == 'calibration'
                    and baseline[mid]['pairedEligible'] for mid in TARGETS), 'Target cohort differs')

    name, sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / name, sha)
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    members = defaultdict(set)
    for row in maps.values():
        members[row['seriesId']].add(row['matchId'])
    complete = {sid: proof['sourceMapIds'] for sid in members
                if (proof := source_membership(bracket, members[sid], sid, check_score=True))['status'] == 'complete_map_list'}
    require(complete[SERIES] == TARGETS and DONOR in complete[maps[DONOR]['seriesId']], 'Valve membership differs')

    headers, clocks = archive_evidence(plan)
    require(all(mid not in headers for mid in TARGETS) and DONOR not in clocks, 'Pilot evidence changed')
    earlier = replay_checks([DONOR], replay_cache, direct_cache, maps, provider_root)[DONOR]
    require(earlier['serverBuild'] == BUILD, 'History replay build differs')
    builds = {mid: row['serverBuild'] for mid, row in {**headers, DONOR: earlier}.items()}
    hint = revision_hint(replay_cache, BUILD)
    start = micros(hint['earliestArchiveAt'])
    targets = [maps[mid] for mid in TARGETS]
    first = targets[0]
    cutoff = int(first['startedAtUs'])
    require(cutoff < int(targets[1]['startedAtUs']), 'Series cutoff differs')
    event_ids = {mid for ids in complete.values() for mid in ids}
    pool = [row for row in historical_pool(maps, builds, build=BUILD)
            if row['matchId'] in event_ids and int(row['startedAtUs']) >= start]
    _, initial = inspect_history(first, pool, clocks)
    require(DONOR in {row['matchId'] for row in initial}, 'Required history unavailable in archive')
    optimistic = {t['matchId']: coverage(initial, t) for t in targets}

    receipt = read_pinned(clock_cache / f'stratz-{DONOR}.json', CLOCK_SHA)
    clock = clock_row(maps[DONOR], receipt, earlier=True, league=int(LEAGUE), version=parent['providerGameVersion']['id'])
    require(not processed_before(clock, cutoff), 'History now has timely processing evidence')
    clocks[DONOR] = {key: clock[key] for key in ('parsedDateTime', 'statsDateTime')}
    timely, possible = inspect_history(first, pool, clocks)
    reduced = {t['matchId']: coverage(possible, t) for t in targets}
    require(optimistic[TARGETS[0]]['covered'] and reduced[TARGETS[0]]['pairs']['direAlly'] == 0
            and {row['matchId'] for row in initial} - {row['matchId'] for row in possible} == {DONOR},
            'The archive could still support the first map')
    return dict(format='h3-ti-1130622-calibration-review-v1', scope=plan['scope'], seriesKey=KEY,
                cutoffAt=datetime.fromtimestamp(cutoff // 10**6, timezone.utc).isoformat(), targetMapIds=TARGETS,
                requiredSource=earlier, requiredSourceId=DONOR, archiveSearchHint=hint,
                historicalClock=dict(receiptSha256=CLOCK_SHA, eligibleBeforeSeries=False, **clock),
                providerGameVersion=parent['providerGameVersion'], beforeClockCheck=optimistic, afterClockCheck=reduced,
                timelyHistoryIds=[row['matchId'] for row in timely if builds.get(row['matchId']) == BUILD],
                targetBuildsChecked=0, verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0,
                strictEligibleMaps=0, trainingPerformed=False, deployable=False,
                inputs={**{path.name: sha for path, sha in PROOFS}, QUEUE[0].name: QUEUE[1],
                        name: sha, PINS.name: digest(pins), **ARCHIVES})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'direct_cache', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.direct_cache,
                           args.clock_cache), indent=2, allow_nan=False))
