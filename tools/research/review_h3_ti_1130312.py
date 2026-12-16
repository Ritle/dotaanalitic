"""Verify archived history before TI calibration series 1130312."""

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, inspect_history
from build_h3_development_tables import micros
from plan_h3_calibration_recovery import BRACKETS
from plan_h3_wallachia7_history import joint_request
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_ti_1130622 import PREVIOUS, PROOFS, archive_evidence
from review_h3_ti_calibration import ARCHIVES, LEAGUE, QUEUE, replay_checks, revision_hint


SERIES = '1130312'
KEY = json.dumps(['opendota', SERIES], separators=(',', ':'))
TARGETS = ['8944628326', '8944692094']
BUILD = '6901'
CLOCK_PINS = {
    '8944475901': 'e84ede998145ed222a4a2876646bc3e46711e08d206a181572153e1574439098',
    '8944475950': 'da558f91d3b7f15fe5010c68da663f1a9efce84f4f03f5c59e69480f3f1654e0',
    '8944566156': '59ae534e797a24a15f3daa3edcf3337827f5ed86200cc9d65c951c7cd11eadbf',
    '8944525313': '9dc457bbf39e0c2bc3527bf47bb135f708d66f04a906469eca9bd2c559fc8192',
    '8944570404': '54d2483dcffde2851204fb361dab5f19004128c2aa06e17d585f5e9830415eac',
}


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

    bracket_name, bracket_sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / bracket_name, bracket_sha)
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    members = defaultdict(set)
    for row in maps.values():
        members[row['seriesId']].add(row['matchId'])
    complete = {sid: proof['sourceMapIds'] for sid in members
                if (proof := source_membership(bracket, members[sid], sid, check_score=True))['status'] == 'complete_map_list'}
    require(complete[SERIES] == TARGETS, 'Valve membership differs')

    targets = [maps[mid] for mid in TARGETS]
    cutoff = int(targets[0]['startedAtUs'])
    require(cutoff < int(targets[1]['startedAtUs']), 'Series cutoff differs')
    earlier_headers, clocks = archive_evidence(plan)
    require(all(mid not in earlier_headers for mid in TARGETS) and not CLOCK_PINS.keys() & clocks.keys(),
            'Pilot evidence changed')
    headers = replay_checks(CLOCK_PINS, replay_cache, direct_cache, maps, provider_root)
    require(all(header['serverBuild'] == BUILD for header in headers.values()), 'History replay build differs')
    builds = {mid: row['serverBuild'] for mid, row in {**earlier_headers, **headers}.items()}
    hint = revision_hint(replay_cache, BUILD)
    start = micros(hint['earliestArchiveAt'])
    event_ids = {mid for ids in complete.values() for mid in ids}
    pool = [row for row in historical_pool(maps, builds, build=BUILD)
            if row['matchId'] in event_ids and int(row['startedAtUs']) >= start]
    _, initial = inspect_history(targets[0], pool, clocks)

    historical_clocks = {}
    version = parent['providerGameVersion']
    for mid, sha in CLOCK_PINS.items():
        receipt = read_pinned(clock_cache / f'stratz-{mid}.json', sha)
        clock = clock_row(maps[mid], receipt, earlier=True, league=int(LEAGUE), version=version['id'])
        require(not processed_before(clock, cutoff), 'History now has timely processing evidence')
        historical_clocks[mid] = dict(receiptSha256=sha, eligibleBeforeSeries=False, **clock)
        clocks[mid] = {key: clock[key] for key in ('parsedDateTime', 'statsDateTime')}
    timely, possible = inspect_history(targets[0], pool, clocks)
    initial_ids = sorted(row['matchId'] for row in initial)
    possible_ids = sorted(row['matchId'] for row in possible)
    require(set(initial_ids) - set(possible_ids) == CLOCK_PINS.keys(), 'Expected late sources were not excluded')

    known = [row for row in timely if builds.get(row['matchId']) == BUILD]
    candidates = [row for row in possible if row not in known]
    options, minimum = joint_request(targets, known, candidates, max_sources=len(candidates))
    essential = sorted(candidate['matchId'] for candidate in candidates
                       if any(not coverage([row for row in possible if row is not candidate], target)['covered']
                              for target in targets))
    require(len(initial_ids) == 12 and len(possible_ids) == 7 and not known
            and options == 1 and len(minimum) == 4 and sorted(minimum) == essential,
            'Remaining archive coverage differs')
    return dict(format='h3-ti-1130312-calibration-review-v1', scope=plan['scope'], seriesKey=KEY,
                cutoffAt=datetime.fromtimestamp(cutoff // 10**6, timezone.utc).isoformat(), targetMapIds=TARGETS,
                headers=headers, historicalClocks=historical_clocks, archiveSearchHint=hint, providerGameVersion=version,
                candidateHistoryIdsBefore=initial_ids, candidateHistoryIdsAfter=possible_ids,
                remainingPotentialCoverage={target['matchId']: coverage(possible, target) for target in targets},
                timelyHistoryIds=[row['matchId'] for row in known], minimumAdditionalHistoryIds=minimum,
                minimumAdditionalHistoryOptions=options, essentialSourceIds=essential,
                targetBuildsChecked=0, verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0,
                strictEligibleMaps=0, trainingPerformed=False, deployable=False,
                inputs={**{path.name: sha for path, sha in PROOFS}, QUEUE[0].name: QUEUE[1],
                        bracket_name: bracket_sha, PINS.name: digest(pins), **ARCHIVES})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'direct_cache', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.direct_cache,
                           args.clock_cache), indent=2, allow_nan=False))
