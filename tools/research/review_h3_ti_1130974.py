"""Verify exact-build and point-in-time draft history for TI calibration series 1130974."""

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, inspect_history
from build_h3_development_tables import EVIDENCE, micros
from plan_h3_calibration_recovery import BRACKETS, TABLE, target_profile
from review_h3_dreamleague_6791 import historical_pool, read_archived_profile, verify_client
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_stratz_patches import CATALOG_SHA, PINS as VERSION_PINS, SOURCE as VERSION_SOURCE, decoded
from review_h3_ti_calibration import ARCHIVES, LEAGUE, QUEUE, replay_checks, revision_hint


PARENT = (EVIDENCE / 's3-04-h3-ti-calibration-replays.json',
          '4cacf08fdcbebdab57021616423cc433ca1bbccc769cde93457edb815345351d')
SERIES = '1130974'
BUILD = '6903'
VERSION = 189
TARGETS = ['8948311007', '8948420293', '8948533452']
DONORS = ['8948026518', '8948094346', '8948244379']
PROFILE_FILES = {
    'steam.inf': '49fe728a2fe7b08e757493b7f25f1427b36261f78d18ea4e4fd2d1b142a2462b',
    'pak01_dir.txt': 'adc96241985f2055539a8d3f35b9dad8a7a4662f93a85f19bdef9bd5228313d4',
    'npc_heroes.txt': '03375c615ae05cc71ffedf3a9df407ba9925d31d42d864e6e449423bccad1b6f',
    'dotabuff-steam.inf': 'd4ef302fabe030ddab43d00b417c031ba9f49319e6101d752549f152a460ef76',
}
CLOCK_FILES = {
    '8948026518': '6ed20f5218dfc40750a2f297a2120a1cadf25f7f63d7588879e17bceddfd1aa4',
    '8948094346': '70d602511e1badaccff871dab15739547b738c52751dae5002929e2594b36d9f',
    '8948244379': '215b966c4524034354eb1a793674d5eb8225961a5773f2401baa3f22e5532d64',
}


def history_coverage(targets, donors, clock_evidence):
    clocks = {mid: {k: row[k] for k in ('parsedDateTime', 'statsDateTime')} for mid, row in clock_evidence.items()}
    timely, possible = inspect_history(targets[0], donors, clocks)
    return dict(observed=[m['matchId'] for m in timely], possible=[m['matchId'] for m in possible],
                targets={target['matchId']: dict(timely=coverage(timely, target), optimistic=coverage(possible, target))
                         for target in targets})


def review_blocked_series(archive_root, provider_root, replay_cache, client_cache, direct_cache, *,
                          series_id, server_build, target_ids, donor_ids, profile_files, clock_files,
                          previous=PARENT, clock_roots=None, other_clock_reports=()):
    series_key = json.dumps(['opendota', series_id], separators=(',', ':'))
    parent, plan, frozen = (read_pinned(*pin) for pin in (previous, QUEUE, TABLE))
    source_pins = PINS.read_bytes()
    require(plan['inputs'][PINS.name] == digest(source_pins) and parent['inputs'][QUEUE[0].name] == QUEUE[1]
            and plan['verifiedCommon'] == parent.get('previousCommon', parent['verifiedCommon'])
            and plan['strictEligibleMaps'] == parent['strictEligibleMaps'] == 0, 'Calibration baseline differs')
    prior_headers = dict(parent['headers'])
    additional_clocks = []
    for pin in other_clock_reports:
        extra = read_pinned(*pin)
        require(extra['inputs'][QUEUE[0].name] == QUEUE[1] and extra['scope'] == plan['scope'],
                'Archive clock evidence belongs to another cohort')
        if 'requiredSourceId' in extra:
            mid = extra['requiredSourceId']
            extra_headers = {mid: extra['requiredSource']}
            extra_clocks = {mid: extra['historicalClock']}
        else:
            extra_headers, extra_clocks = extra['headers'], extra['historicalClocks']
        for mid, header in extra_headers.items():
            require(prior_headers.setdefault(mid, header) == header, 'Archive replay receipt differs')
        additional_clocks.append(extra_clocks)
    pins = json.loads(source_pins)
    sources = {key: read_pinned(archive_root / entry['path'], entry['sha256']) for key, entry in pins.items()
               if key in ('history', 'meta', 'h2', 'refs') or key.startswith('cat-')}
    maps, baseline = index(sources['history']['maps']), index(sources['h2']['rows'])
    meta = index(sources['meta'])
    frozen_rows = [*frozen['rows'], *plan['addedCalibrationRows'], *parent.get('addedCalibrationRows', [])]
    calibration = [row for row in frozen_rows if row['window'] == 'calibration']
    verified_common = dict(maps=len(calibration), wholeSeries=len({row['seriesKey'] for row in calibration}))
    require(sources['h2']['independentTest'] is False and sources['h2']['syntheticOnly'] is False
            and len({row['matchId'] for row in calibration}) == len(calibration)
            and verified_common == parent['verifiedCommon']
            and all(row['matchId'] not in target_ids and row['seriesKey'] != series_key for row in frozen_rows)
            and all(baseline[mid]['seriesKey'] == series_key and baseline[mid]['nominalWindow'] == 'calibration'
                    and baseline[mid]['pairedEligible'] for mid in target_ids), 'Target cohort differs')
    name, sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / name, sha)
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    members = defaultdict(set)
    for row in maps.values():
        members[row['seriesId']].add(row['matchId'])
    membership = source_membership(bracket, members[series_id], series_id, check_score=True)
    require(membership['status'] == 'complete_map_list' and membership['sourceMapIds'] == target_ids,
            'Target membership differs from the bracket')
    targets = [maps[mid] for mid in target_ids]
    first = targets[0]
    cutoff = int(first['startedAtUs'])
    require(all(int(first['startedAtUs']) <= int(row['startedAtUs']) for row in targets), 'Series cutoff differs')

    headers = replay_checks(target_ids + donor_ids, replay_cache, direct_cache, maps, provider_root)
    reused = [mid for mid in target_ids + donor_ids if mid in prior_headers]
    require(all(prior_headers[mid] == headers[mid] for mid in reused)
            and all(row['serverBuild'] == server_build for row in headers.values()), 'Observed build or reused receipt differs')
    builds = {mid: row['serverBuild'] for mid, row in {**prior_headers, **headers}.items()}
    hint = revision_hint(replay_cache, server_build)
    client, profile = read_archived_profile(
        sources, build=server_build, cache=client_cache, logs_cache=replay_cache, hashes={**ARCHIVES, **profile_files},
        tracker_revision=hint['steamTracking']['revision'], dotabuff_revision=hint['dotabuff']['revision'])
    resource = verify_client((client_cache / 'dotabuff-steam.inf').read_bytes(),
                             (client_cache / 'pak01_dir.txt').read_bytes(),
                             (client_cache / 'npc_heroes.txt').read_bytes(), build=server_build)
    require(client['resource'] == resource and max(micros(client[k]) for k in (
        'steamTrackingCommitAt', 'dotabuffCommitAt')) < cutoff, 'Archived client proof differs')
    refs = [(micros(row['commit']['committer']['date']), row['sha']) for row in sources['refs']]
    inputs = {}
    for target in targets:
        mid = target['matchId']
        _, revision, values = target_profile(target, baseline[mid], builds, {server_build: profile}, refs, sources)
        require(values is not None, 'Draft hero profile is incomplete')
        inputs[mid] = dict(catalogueRevision=revision, profileInputs=values)

    catalogue = read_pinned(archive_root / VERSION_SOURCE, VERSION_PINS[VERSION_SOURCE])['catalog']
    version, = [v for v in decoded(catalogue['body'], CATALOG_SHA)['constants']['gameVersions'] if v['id'] == VERSION]
    clock_evidence = {}
    for mid in donor_ids:
        donor = maps[mid]
        proof = source_membership(bracket, members[donor['seriesId']], donor['seriesId'], check_score=True)
        require(proof['status'] == 'complete_map_list' and mid in proof['sourceMapIds'] and donor['seriesId'] != series_id
                and int(donor['completedAtUs']) < cutoff, 'History membership or cutoff differs')
        root = (clock_roots or {}).get(mid, client_cache)
        receipt = read_pinned(root / f'stratz-{mid}.json', clock_files[mid])
        clock = clock_row(donor, receipt, earlier=True, league=int(LEAGUE), version=VERSION)
        clock_evidence[mid] = dict(receiptSha256=clock_files[mid], eligibleBeforeSeries=processed_before(clock, cutoff), **clock)

    donors = [maps[mid] for mid in donor_ids]
    chosen = history_coverage(targets, donors, clock_evidence)
    start = micros(hint['earliestArchiveAt'])
    pool = [row for row in historical_pool(maps, builds, build=server_build) if start <= int(row['startedAtUs'])]
    _, comparable = inspect_history(first, pool, {})
    same_event = [row for row in comparable if meta[row['matchId']]['leagueId'] == meta[first['matchId']]['leagueId']]
    archive_clocks = dict(clock_evidence)
    for extra_clocks in additional_clocks:
        for mid, clock in extra_clocks.items():
            require(archive_clocks.setdefault(mid, clock)['receiptSha256'] == clock['receiptSha256'],
                    'Archive clock receipt differs')
    all_possible = history_coverage(targets, same_event, archive_clocks)
    require(not all(item['optimistic']['covered'] for item in all_possible['targets'].values()),
            'Archive now supports a whole-series follow-up')
    return dict(format=f'h3-ti-{series_id}-calibration-review-v1', scope=plan['scope'], seriesKey=series_key,
                cutoffAt=datetime.fromtimestamp(cutoff // 10**6, timezone.utc).isoformat(), targetMembership=membership,
                serverBuild=server_build, headers=headers, reusedHeaders=reused, client=client, profileInputs=inputs,
                providerGameVersion=dict(id=VERSION, name=version['name']), historicalClocks=clock_evidence,
                chosenHistory=chosen, archiveSearchHint=hint, afterArchiveHint=all_possible,
                otherEventMapsInArchiveWindow=len(comparable) - len(same_event), verifiedCommon=verified_common,
                calibrationMapsAdded=0, strictEligibleMaps=0, trainingPerformed=False, deployable=False,
                inputs={previous[0].name: previous[1], QUEUE[0].name: QUEUE[1], TABLE[0].name: TABLE[1],
                        name: sha, PINS.name: digest(source_pins), VERSION_SOURCE: VERSION_PINS[VERSION_SOURCE],
                        **ARCHIVES, **profile_files, **{path.name: sha for path, sha in other_clock_reports}})


def build(archive_root, provider_root, replay_cache, client_cache, direct_cache):
    return review_blocked_series(archive_root, provider_root, replay_cache, client_cache, direct_cache,
                                 series_id=SERIES, server_build=BUILD, target_ids=TARGETS, donor_ids=DONORS,
                                 profile_files=PROFILE_FILES, clock_files=CLOCK_FILES)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'client_cache', 'direct_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.client_cache,
                           args.direct_cache), indent=2, allow_nan=False))
