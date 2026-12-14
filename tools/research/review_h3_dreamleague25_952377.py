"""Verify the frozen follow-up series 952377 and its eligible earlier maps."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import differences, index, inspect_history
from plan_h3_dreamleague25_profile_gaps import profile_gap_context
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_6725_follow_up import training_events
from review_h3_dreamleague25_6332 import (
    BUILD, CLIENT, DOTABUFF, FILES, LEAGUE, REPORT as PRIOR, TRACKER, VERSION_CATALOGUE,
    clock_scope, stratz_version, verified_locators,
)
from review_h3_dreamleague25_discovery import record_headers
from review_h3_dreamleague25_profiles import archive_time
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save


BASELINE = (PRIOR, 'fe31dbf3ccb8d1c60482c64a96b493fefb4434639f54da3bdf1e4901502df438')
SERIES = '952377'
TARGETS = ('8188051616', '8188122665')
REUSED = '8185744704'
NEW_DONORS = ('8187923027', '8187668360')
CACHE = Path('.tools/h3-dreamleague25-952377')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague25-6332-952377.json')
LOCATORS = {
    '8188051616': '8dc5c44c1f1551fa65c7c43363b433259b08ab0823eec47b883c624495b54d70',
    '8187923027': 'f9fd9f489f2dba7f980043a6bf7423ed100f105f88a3e2f4c2f5e6e0575ad016',
    '8187668360': '4c00e89885cf4c1684b99b89d2410e31b7a7344e831dae72ab10718dc4fa30bf',
}


def verify_plan(state, rows, builds, clocks, profiles):
    event, = [row for row in training_events(state, rows, builds, clocks, profiles)
              if row['providerLeagueId'] == LEAGUE]
    batch, = [row for row in event['batches'] if row['buildHypothesis'] == BUILD]
    key = json.dumps(['opendota', SERIES], separators=(',', ':'))
    group, = [row for row in batch['batch'] if row['series'] == key]
    require(tuple(group['pending']) == TARGETS and tuple(group['targets']) == TARGETS
            and group['historyToVerify'] == dict(zip(TARGETS, NEW_DONORS, strict=True))
            and group['verifiedHistory'] == {TARGETS[0]: [], TARGETS[1]: [REUSED]}
            and set(group['newHeaderIds']) == LOCATORS.keys()
            and set(group['newClockIds']) == set(NEW_DONORS), 'Frozen follow-up request differs')
    return group


def review(mode, match_ids=()):
    state, builds, clocks, profiles, *_ = profile_gap_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    baseline = read_pinned(*BASELINE)
    require(baseline['sourcePinsSha256'] == state['sourcePinsSha256'], 'Source set changed')
    add_observations(baseline, builds, clocks)
    client, profile = read_archived_profile(
        sources, build=BUILD, cache=CLIENT, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(baseline['profile'] == {**client, 'heroes': len(profile)} and BUILD not in profiles,
            'Archived profile differs')
    profiles[BUILD] = profile
    initial, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    totals = training_whole_series(state, before)
    require(totals == baseline['trainingWholeSeries']['after']
            and initial['strictEligibleMaps'] == baseline['strictEligibleMaps']['after'], 'Prior coverage differs')
    planned = verify_plan(state, before, builds, clocks, profiles)
    archive_at = archive_time(max(client['steamTrackingCommitAt'], client['dotabuffCommitAt']))
    require(builds.get(TARGETS[1]) == builds.get(REUSED) == BUILD
            and maps[REUSED]['seriesId'] != SERIES
            and all(archive_at < int(maps[mid]['startedAtUs']) for mid in (*TARGETS, *NEW_DONORS, REUSED)),
            'Unexpected archive or reused build')
    urls, evidence = verified_locators(state, maps, target_ids=TARGETS, locator_pins=LOCATORS, cache=CACHE)
    if mode == 'capture':
        selected = {mid: urls[mid] for mid in match_ids} if match_ids else urls
        capture(maps, selected, CACHE, retry_transport=True)
        return {'replayHeaders': len(selected)}

    headers, hashes = {}, {}
    record_headers(CACHE, urls, maps, builds, headers, hashes)
    targets = [maps[mid] for mid in TARGETS]
    donors = [maps[mid] for mid in (*NEW_DONORS, REUSED)]
    needed = clock_scope(targets, donors, builds, clocks)
    require(set(needed) <= set(NEW_DONORS), 'Unplanned clock request')
    if mode == 'clocks':
        return {'clockIds': needed}

    version = stratz_version()
    receipts, verified = {}, {}
    load_receipts(CACHE, ['stratz-' + mid for mid in needed], receipts, hashes)
    for mid in needed:
        clock = clock_row(maps[mid], receipts['stratz-' + mid], True, league=int(LEAGUE), version=version)
        verified[mid] = clock
        clocks[mid] = {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')}

    same = [row for row in donors if builds.get(row['matchId']) == BUILD]
    reviews = []
    for target in targets:
        mid = target['matchId']
        timely, _ = inspect_history(target, same, clocks)
        sides = [[player['heroId'] for player in target['players'] if (player['slot'] >= 128) == dire]
                 for dire in (False, True)]
        reviews.append(dict(matchId=mid, build=builds[mid], cutoffAtUs=target['startedAtUs'],
                            profileRadiantMinusDire=differences(profile, sides) if builds[mid] == BUILD else None,
                            timelyHistory=coverage(timely if builds[mid] == BUILD else [], target)))

    final, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    gained = sorted(mid for mid, row in after.items() if row['complete'] and not before[mid]['complete'])
    require(all(after[mid]['window'] == 'train' for mid in gained)
            and final['strictEligibleMaps'] == initial['strictEligibleMaps'], 'Coverage outside training changed')
    result = dict(format='h3-dreamleague25-6332-952377-review-v1', scope='exposed_development_only', window='train',
                  inputs={path.as_posix(): digest for path, digest in (BASELINE, VERSION_CATALOGUE)},
                  sourcePinsSha256=state['sourcePinsSha256'], profile=baseline['profile'],
                  providerGameVersionId=version, planned=planned, reusedEarlierMap=REUSED,
                  valveMembership=evidence[TARGETS[0]]['valveMembership'], replayLocators=evidence,
                  headers=headers, receiptSha256=hashes, historicalClocks=verified, targets=reviews,
                  trainingWholeSeries=dict(before=totals, after=training_whole_series(state, after)),
                  newlyCoveredMaps=gained, strictEligibleMaps=final['strictEligibleMaps'],
                  openDotaReceipts=len(urls), replayHeaders=len(headers), stratzRequests=len(needed),
                  trainingPerformed=False, deployable=False)
    if mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published 952377 report differs')
    return {key: result[key] for key in ('targets', 'newlyCoveredMaps', 'stratzRequests')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--match-id', action='append', choices=LOCATORS, default=[])
    args = parser.parse_args()
    if args.match_id and args.mode != 'capture':
        parser.error('--match-id requires capture mode')
    print(json.dumps(review(args.mode, args.match_id)))
