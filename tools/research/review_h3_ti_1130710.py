"""Reproduce the two common calibration rows for The International series 1130710."""

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index
from build_h3_development_tables import EVIDENCE, micros
from plan_h3_calibration_recovery import BRACKETS, TABLE, calibration_rows
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_ti_1130669 import CLOCK_FILES, PROFILE_FILES
from review_h3_ti_calibration import ARCHIVES, LEAGUE, QUEUE, replay_checks, revision_hint


PARENT = (EVIDENCE / 's3-04-h3-ti-1130669.json',
          '6040202e98b495ebfbce376122a67a0aee9781b1a1e9160a9b63fdd3272f2e63')
SERIES = '1130710'
KEY = json.dumps(['opendota', SERIES], separators=(',', ':'))
BUILD = '6902'
VERSION = 189
TARGETS = ['8946858055', '8947050343']
REUSED = ['8946285985', '8946552436']
NEW_DONOR = '8946386614'
NEW_CLOCK = '4ae902e8398a4377662f47c9fdc15e549942675a49b67be16b0256daffcd2979'


def build(archive_root, provider_root, replay_cache, client_cache, direct_cache, clock_cache):
    parent, plan, frozen = (read_pinned(*pin) for pin in (PARENT, QUEUE, TABLE))
    source_pins = PINS.read_bytes()
    require(plan['inputs'][PINS.name] == digest(source_pins) and parent['inputs'][QUEUE[0].name] == QUEUE[1]
            and plan['verifiedCommon'] == parent['verifiedCommon']
            and plan['strictEligibleMaps'] == parent['strictEligibleMaps'] == 0, 'Calibration baseline differs')
    pins = json.loads(source_pins)
    sources = {key: read_pinned(archive_root / entry['path'], entry['sha256']) for key, entry in pins.items()
               if key in ('history', 'h2', 'refs') or key.startswith('cat-')}
    maps, baseline = index(sources['history']['maps']), index(sources['h2']['rows'])
    frozen_rows = [*frozen['rows'], *plan['addedCalibrationRows']]
    calibration = [row for row in frozen_rows if row['window'] == 'calibration']
    before = dict(maps=len(calibration), wholeSeries=len({row['seriesKey'] for row in calibration}))
    require(before == plan['verifiedCommon'] and sources['h2']['independentTest'] is False
            and sources['h2']['syntheticOnly'] is False
            and all(row['matchId'] not in TARGETS and row['seriesKey'] != KEY for row in frozen_rows),
            'Target already used or outside development')

    name, sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / name, sha)
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    cohort = {mid for mid, row in maps.items() if row['seriesId'] == SERIES}
    membership = source_membership(bracket, cohort, SERIES, check_score=True)
    require(membership['status'] == 'complete_map_list' and membership['sourceMapIds'] == TARGETS,
            'Target membership differs from the bracket')
    cutoff = int(maps[TARGETS[0]]['startedAtUs'])
    require(all(int(maps[mid]['startedAtUs']) >= cutoff for mid in TARGETS), 'Series cutoff differs')

    history = sorted([maps[mid] for mid in [*REUSED, NEW_DONOR]], key=lambda row: int(row['startedAtUs']))
    header_ids = [*TARGETS, *(row['matchId'] for row in history)]
    headers = replay_checks(header_ids, replay_cache, direct_cache, maps, provider_root)
    builds = {mid: row['serverBuild'] for mid, row in headers.items()}
    require(all(build == BUILD for build in builds.values())
            and all(parent['headers'][mid] == headers[mid] for mid in REUSED), 'Build or reused header differs')
    hint = revision_hint(replay_cache, BUILD)
    client, profile = read_archived_profile(
        sources, build=BUILD, cache=client_cache, logs_cache=replay_cache, hashes={**ARCHIVES, **PROFILE_FILES},
        tracker_revision=hint['steamTracking']['revision'], dotabuff_revision=hint['dotabuff']['revision'])
    require(client == parent['client'] and max(micros(client[k]) for k in (
        'steamTrackingCommitAt', 'dotabuffCommitAt')) < cutoff, 'Reused client proof differs')

    clock_evidence, clocks = {}, {}
    require(parent['providerGameVersion']['id'] == VERSION, 'Provider patch catalogue differs')
    for row in history:
        mid, sid = row['matchId'], row['seriesId']
        members = {member for member, match in maps.items() if match['seriesId'] == sid}
        proof = source_membership(bracket, members, sid, check_score=True)
        require(proof['status'] == 'complete_map_list' and mid in proof['sourceMapIds'] and sid != SERIES,
                'History membership differs')
        root, pin = (clock_cache, NEW_CLOCK) if mid == NEW_DONOR else (client_cache, CLOCK_FILES[mid])
        receipt = read_pinned(root / f'stratz-{mid}.json', pin)
        clock = clock_row(row, receipt, earlier=True, league=int(LEAGUE), version=VERSION)
        require(processed_before(clock, cutoff), 'History was processed after the series cutoff')
        evidence = dict(receiptSha256=pin, eligibleBeforeSeries=True, **clock)
        require(mid == NEW_DONOR or evidence == parent['historicalClocks'][mid], 'Reused STRATZ proof differs')
        clock_evidence[mid] = evidence
        clocks[mid] = {key: clock[key] for key in ('parsedDateTime', 'statsDateTime')}

    ready, known_gaps, unknown, tables = calibration_rows(
        {KEY: {'maps': TARGETS}}, {}, baseline, maps, builds, clocks, {BUILD: profile}, sources, history)
    require(ready == {KEY: TARGETS} and not known_gaps and not unknown
            and tables['orders'] == frozen['featureOrder'] == plan['featureOrder']
            and [row['matchId'] for row in tables['rows']] == TARGETS, 'Whole-series feature inputs are incomplete')
    after = dict(maps=before['maps'] + len(tables['rows']), wholeSeries=before['wholeSeries'] + len(ready))
    minimum = plan['minimumMaps']
    return dict(format='h3-ti-1130710-calibration-review-v1', scope=plan['scope'], seriesKey=KEY,
                cutoffAt=datetime.fromtimestamp(cutoff // 10**6, timezone.utc).isoformat(), targetMembership=membership,
                serverBuild=BUILD, headers=headers, reusedHeaders=REUSED,
                client=client, providerGameVersion=parent['providerGameVersion'], historicalClocks=clock_evidence,
                featureOrder=tables['orders'], addedCalibrationRows=tables['rows'], previousCommon=before,
                verifiedCommon=after, minimumMaps=minimum, remainingMaps=max(0, minimum - after['maps']),
                calibrationMapsAdded=len(tables['rows']), strictEligibleMaps=0, trainingPerformed=False, deployable=False,
                inputs={PARENT[0].name: PARENT[1], QUEUE[0].name: QUEUE[1], TABLE[0].name: TABLE[1],
                        name: sha, PINS.name: digest(source_pins), **ARCHIVES, **PROFILE_FILES})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'client_cache', 'direct_cache', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.client_cache,
                           args.direct_cache, args.clock_cache), indent=2, allow_nan=False))
