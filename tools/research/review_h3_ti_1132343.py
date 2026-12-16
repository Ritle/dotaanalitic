"""Verify two mandatory history sources for TI calibration series 1132343."""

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
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from review_h3_ti_calibration import ARCHIVES, LEAGUE, replay_checks, revision_hint


PARENT = (EVIDENCE / 's3-04-h3-ti-1130328.json',
          '111ec3d8ca8f511a0c600ace234fb8956e31ca18573a53e1f809ff3021a83b25')
BUILD, VERSION = '6907', 189
LATE, TIMELY = '8955304019', '8955653541'
DIRECT_SHA = '9ed36e4d019db3621a99da0989ad249d24569f9089945ac325253a2934cc3b0b'
CLOCK_PINS = {
    LATE: '87c28e6c710955347e50250e9e8bb72fcc8a8d062f47329fb2aeb0750e509e8b',
    TIMELY: '92cdc09bce4c4b97cdab66f850e41c475865f3a3d6e0929d29a19c95e42c904c',
}
SERIES_TARGETS = {
    '1132343': ['8956780728', '8956821666', '8956877335'],
    '1132374': ['8956943534', '8957013760', '8957086928'],
}


def audit_series(targets, pool, clocks, builds, provider_root):
    cutoff = int(targets[0]['startedAtUs'])
    require(all(int(target['startedAtUs']) > cutoff for target in targets[1:]), 'Series cutoff differs')
    _, previous = inspect_history(targets[0], pool, {})
    for row in [*targets, *previous]:
        archived_replay_url(row, int(LEAGUE), archive_root=provider_root)
    timely, remaining = inspect_history(targets[0], pool, clocks)
    before_ids, remaining_ids = [[row['matchId'] for row in rows] for rows in (previous, remaining)]
    require(set(before_ids) - set(remaining_ids) == {LATE}
            and processed_before(clocks[TIMELY], cutoff), 'History availability differs')
    known = [row for row in timely if builds.get(row['matchId']) == BUILD]
    estimates = {target['matchId']: coverage(remaining, target) for target in targets}
    minimum_options, minimum_ids, essential = 0, None, []
    if all(row['covered'] for row in estimates.values()):
        candidates = [row for row in remaining if row not in known]
        minimum_options, minimum_ids = joint_request(targets, known, candidates, max_sources=4)
        essential = sorted(candidate['matchId'] for candidate in candidates
                           if any(not coverage([row for row in remaining if row is not candidate], target)['covered']
                                  for target in targets))
    return dict(cutoffAt=datetime.fromtimestamp(cutoff // 10**6, timezone.utc).isoformat(),
                targetMapIds=[target['matchId'] for target in targets], candidateHistoryIdsBefore=before_ids,
                candidateHistoryIdsAfter=remaining_ids, remainingPotentialCoverage=estimates,
                timelyHistoryIds=[row['matchId'] for row in known], minimumAdditionalHistoryOptions=minimum_options,
                minimumAdditionalHistoryIds=minimum_ids, essentialSourceIds=essential)


def build(archive_root, provider_root, replay_cache, direct_cache, clock_cache):
    parent = read_pinned(*PARENT)
    pins = PINS.read_bytes()
    require(parent['inputs'][PINS.name] == digest(pins) and parent['strictEligibleMaps'] == 0,
            'Calibration baseline differs')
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
    require(sources['h2']['independentTest'] is False and sources['h2']['syntheticOnly'] is False,
            'Target scope differs')
    for sid, ids in SERIES_TARGETS.items():
        key = json.dumps(['opendota', sid], separators=(',', ':'))
        require(complete[sid] == ids and all(baseline[mid]['seriesKey'] == key
                                             and baseline[mid]['nominalWindow'] == 'calibration'
                                             and baseline[mid]['pairedEligible'] for mid in ids), 'Target cohort differs')

    headers = replay_checks([TIMELY], replay_cache, direct_cache, maps, provider_root)
    require(headers[TIMELY]['serverBuild'] == BUILD, 'History replay build differs')
    replay = captured_header(LATE, maps[LATE], read_pinned(clock_cache / f'{LATE}-direct.json', DIRECT_SHA))
    require(replay['url'] == archived_replay_url(maps[LATE], int(LEAGUE), archive_root=provider_root)
            and replay['serverBuild'] is None, 'Late source replay evidence differs')
    headers[LATE] = dict(receiptSha256=DIRECT_SHA, **replay)
    hint = revision_hint(replay_cache, BUILD)
    start = micros(hint['earliestArchiveAt'])
    event_ids = {mid for ids in complete.values() for mid in ids}
    builds = {TIMELY: BUILD}
    pool = [row for row in historical_pool(maps, builds, build=BUILD)
            if row['matchId'] in event_ids and int(row['startedAtUs']) >= start]
    observations = {mid: clock_row(maps[mid], read_pinned(clock_cache / f'stratz-{mid}.json', sha),
                                   earlier=True, league=int(LEAGUE), version=VERSION)
                    for mid, sha in CLOCK_PINS.items()}
    clocks = {mid: {key: row[key] for key in ('parsedDateTime', 'statsDateTime')} for mid, row in observations.items()}
    results = {sid: audit_series([maps[mid] for mid in ids], pool, clocks, builds, provider_root)
               for sid, ids in SERIES_TARGETS.items()}
    early, late = results['1132343'], results['1132374']
    require(len(early['candidateHistoryIdsAfter']) == 7
            and early['remainingPotentialCoverage']['8956780728']['pairs']['direAlly'] == 0
            and early['remainingPotentialCoverage']['8956877335']['pairs']['radiantAlly'] == 0
            and late['minimumAdditionalHistoryOptions'] == 2 and len(late['minimumAdditionalHistoryIds']) == 4
            and late['essentialSourceIds'] == ['8955456108', '8955549026', '8955796155'], 'Archive coverage differs')
    return dict(format='h3-ti-1132343-calibration-review-v1', scope=parent['scope'], series=results, headers=headers,
                historicalClocks={mid: dict(receiptSha256=CLOCK_PINS[mid], **row)
                                  for mid, row in observations.items()},
                archiveSearchHint=hint, providerGameVersion=dict(id=VERSION, label='7.41e'),
                verifiedCommon=parent['verifiedCommon'], targetBuildsChecked=0, calibrationMapsAdded=0,
                strictEligibleMaps=0, trainingPerformed=False, deployable=False,
                inputs={PARENT[0].name: PARENT[1], bracket_name: bracket_sha, PINS.name: digest(pins), **ARCHIVES})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'direct_cache', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.direct_cache,
                           args.clock_cache), indent=2, allow_nan=False))
