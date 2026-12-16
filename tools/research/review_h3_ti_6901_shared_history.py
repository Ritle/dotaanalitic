"""Reproduce the two shared source-clock checks for TI series 1130312 and 1130328."""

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
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_ti_1130312 import BUILD, SERIES, TARGETS
from review_h3_ti_1130622 import PROOFS, archive_evidence
from review_h3_ti_calibration import LEAGUE, QUEUE, replay_checks


PARENT = (EVIDENCE / 's3-04-h3-ti-1130312.json',
          '57fcd997c7cd389e56ddef847c711200e50da94a3c53727bd0e74a0c8900698e')
SERIES_TARGETS = {SERIES: TARGETS, '1130328': ['8944841068', '8944931337', '8945052416']}
CLOCK_PINS = {
    '8944476051': '57d1a88dc8d0b645508998a30e0d986ef26ba6279117ac10117b3bd2082c4342',
    '8944565060': '35ab5379f8c110c726c0213561daac739363fda9cf683793f7817230cf894f70',
}


def audit_series(targets, pool, prior_clocks, new_clocks, builds, provider_root):
    cutoff = int(targets[0]['startedAtUs'])
    require(all(int(target['startedAtUs']) > cutoff for target in targets[1:]), 'Series cutoff differs')
    _, previous = inspect_history(targets[0], pool, prior_clocks)
    for row in [*targets, *previous]:
        archived_replay_url(row, int(LEAGUE), archive_root=provider_root)
    timely, remaining = inspect_history(targets[0], pool, {**prior_clocks, **new_clocks})
    before_ids, remaining_ids = [sorted(row['matchId'] for row in rows) for rows in (previous, remaining)]
    require(set(before_ids) - set(remaining_ids) == new_clocks.keys(), 'Expected late sources were not excluded')
    require(not any(processed_before(clock, cutoff) for clock in new_clocks.values()), 'Clock is now timely')
    known = [row for row in timely if builds.get(row['matchId']) == BUILD]
    estimates = {target['matchId']: coverage(remaining, target) for target in targets}
    minimum_options, minimum_ids, essential = 0, None, []
    if all(row['covered'] for row in estimates.values()):
        candidates = [row for row in remaining if row not in known]
        minimum_options, minimum_ids = joint_request(targets, known, candidates)
        essential = sorted(candidate['matchId'] for candidate in candidates
                           if any(not coverage([row for row in remaining if row is not candidate], target)['covered']
                                  for target in targets))
    return dict(cutoffAt=datetime.fromtimestamp(cutoff // 10**6, timezone.utc).isoformat(),
                targetMapIds=[target['matchId'] for target in targets], candidateHistoryIdsBefore=before_ids,
                candidateHistoryIdsAfter=remaining_ids, remainingPotentialCoverage=estimates,
                timelyHistoryIds=[row['matchId'] for row in known], minimumAdditionalHistoryOptions=minimum_options,
                minimumAdditionalHistoryIds=minimum_ids, essentialSourceIds=essential)


def build(archive_root, provider_root, replay_cache, direct_cache, clock_cache):
    parent, plan = (read_pinned(*pin) for pin in (PARENT, QUEUE))
    pins = PINS.read_bytes()
    require(parent['inputs'][PINS.name] == plan['inputs'][PINS.name] == digest(pins)
            and parent['inputs'][QUEUE[0].name] == QUEUE[1]
            and parent['scope'] == plan['scope'] and parent['strictEligibleMaps'] == 0, 'Calibration baseline differs')
    sources = {key: read_pinned(archive_root / entry['path'], entry['sha256'])
               for key, entry in json.loads(pins).items() if key in ('history', 'h2')}
    maps, baseline = index(sources['history']['maps']), index(sources['h2']['rows'])
    bracket_name, bracket_sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / bracket_name, bracket_sha)
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    members = defaultdict(set)
    for row in maps.values():
        members[row['seriesId']].add(row['matchId'])
    complete = {sid: proof['sourceMapIds'] for sid in members
                if (proof := source_membership(bracket, members[sid], sid, check_score=True))['status'] == 'complete_map_list'}
    require(sources['h2']['independentTest'] is False and sources['h2']['syntheticOnly'] is False
            and all(complete[sid] == ids and all(baseline[mid]['seriesKey'] == json.dumps(['opendota', sid], separators=(',', ':'))
                                                and baseline[mid]['nominalWindow'] == 'calibration'
                                                and baseline[mid]['pairedEligible'] for mid in ids)
                    for sid, ids in SERIES_TARGETS.items()), 'Target cohort differs')

    earlier_headers, prior_clocks = archive_evidence(plan)
    for mid, row in parent['historicalClocks'].items():
        require(mid not in prior_clocks, 'Archive clock evidence overlaps')
        prior_clocks[mid] = {key: row[key] for key in ('parsedDateTime', 'statsDateTime')}
    headers = replay_checks(CLOCK_PINS, replay_cache, direct_cache, maps, provider_root)
    require(not CLOCK_PINS.keys() & prior_clocks.keys()
            and all(row['serverBuild'] == BUILD for row in headers.values()), 'History replay build differs')
    builds = {mid: row['serverBuild'] for mid, row in {**earlier_headers, **parent['headers'], **headers}.items()}
    require(all(mid not in builds for ids in SERIES_TARGETS.values() for mid in ids), 'Target build evidence changed')
    hint = parent['archiveSearchHint']
    start = micros(hint['earliestArchiveAt'])
    event_ids = {mid for ids in complete.values() for mid in ids}
    pool = [row for row in historical_pool(maps, builds, build=BUILD)
            if row['matchId'] in event_ids and int(row['startedAtUs']) >= start]
    version = parent['providerGameVersion']
    observations = {mid: clock_row(maps[mid], read_pinned(clock_cache / f'stratz-{mid}.json', sha),
                                   earlier=True, league=int(LEAGUE), version=version['id'])
                    for mid, sha in CLOCK_PINS.items()}
    new_clocks = {mid: {key: row[key] for key in ('parsedDateTime', 'statsDateTime')} for mid, row in observations.items()}
    results = {sid: audit_series([maps[mid] for mid in ids], pool, prior_clocks, new_clocks, builds, provider_root)
               for sid, ids in SERIES_TARGETS.items()}
    early, late = results[SERIES], results['1130328']
    require(early['candidateHistoryIdsBefore'] == parent['candidateHistoryIdsAfter']
            and early['remainingPotentialCoverage'][TARGETS[0]]['pairs']['direAlly'] == 0
            and not early['timelyHistoryIds'] and not late['timelyHistoryIds']
            and len(late['candidateHistoryIdsAfter']) == 17 and late['minimumAdditionalHistoryOptions'] == 1
            and late['essentialSourceIds'] == ['8944680063'], 'Remaining archive coverage differs')
    return dict(format='h3-ti-6901-shared-history-review-v1', scope=parent['scope'], series=results, headers=headers,
                historicalClocks={mid: dict(receiptSha256=CLOCK_PINS[mid], **row)
                                  for mid, row in observations.items()},
                archiveSearchHint=hint, providerGameVersion=version, verifiedCommon=parent['verifiedCommon'],
                targetBuildsChecked=0, calibrationMapsAdded=0, strictEligibleMaps=0, trainingPerformed=False,
                deployable=False, inputs={**{path.name: sha for path, sha in (*PROOFS, PARENT, QUEUE)},
                                          bracket_name: bracket_sha, PINS.name: digest(pins)})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'direct_cache', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.direct_cache,
                           args.clock_cache), indent=2, allow_nan=False))
