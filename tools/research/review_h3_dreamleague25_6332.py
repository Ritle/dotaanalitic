"""Verify the frozen 6332 DreamLeague series and its three historical sources."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import differences, index, inspect_history
from plan_h3_bracket_requests import BRACKETS
from plan_h3_dreamleague25_profile_gaps import REPORT as PLAN, profile_gap_context
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague25_discovery import LEAGUE, record_headers
from review_h3_dreamleague25_profiles import archive_time
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import read_pinned, require, save, sha


BUILD = '6332'
SERIES = '952582'
TARGETS = ('8189149640', '8189233392')
DONORS = ('8185744704', '8187313774', '8188122665')
CACHE = Path('.tools/h3-dreamleague25-952582')
CLIENT = Path('.tools/h3-dreamleague25-6332')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague25-6332.json')
QUEUE = (PLAN, 'd5c6c7837ab453fdfa063cd125ab74015ea6540653c600a9d3d9bb9164827528')
VERSION_CATALOGUE = (Path('.tools/h3-stratz-pilot-patch-receipts-r1.json'),
                     'af031bdf42a3a8ed1f41d82b57e1ebbc975e07cd2604162aac0c818b352a445b')
TRACKER = 'a426f66dd2616dcc79c2c623f54e91119d1b55ff'
DOTABUFF = '749eee4a61c1d91ea1e0c6bb3a29c570fd4e5b9d'
FILES = {
    'tracker-commits.json': 'c7f184429c032c2def6f0cbfada1389da8b64866bc1eedc01623c2434fc993ce',
    'dotabuff-commits.json': 'f1559b10e053bbb29bb317c73e71b3234c8eb491046f990412db2c45a5cd2486',
    'steam.inf': '202df8cb096fed935c2c86d87828ddbbfb40be3f669fa2d1558fca38d1adc85e',
    'pak01_dir.txt': '8101cb43d7496523b01b3963faef31438850857e431c081e30e2917686e368fa',
    'npc_heroes.txt': '87d6bacc4a0ab09f94da1427c929d2183ebf20c7a4d8104c4937bccb4e95d0da',
}
LOCATORS = {
    '8189149640': 'b0793db7125efba6d1e2d7ad3cb2f7a1e67d286a24f54fb243490097d1cd6563',
    '8185744704': 'f2e96653bb5dfea8b990bd51b88b6e1589fe147350fd6aab6b3bc30f74238bed',
    '8187313774': 'd8cdd68108003e2df39fa361e01b04e1715db070f81cff6e64f8450607767e3f',
    '8188122665': '1e97fc058bd8a75fd3344acaaa188e7a0014b143c57dcbbdeba1f61421ad3f7c',
}


def verified_locators(state, maps, *, target_ids=TARGETS, locator_pins=LOCATORS, cache=CACHE):
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Unexpected Valve archive')
    urls, evidence = {}, {}
    for mid in dict.fromkeys((*locator_pins, *target_ids)):
        match = maps[mid]
        sid = match['seriesId']
        membership = state['membership'][json.dumps(['opendota', sid], separators=(',', ':'))]
        require(membership['status'] == 'complete_map_list' and mid in membership['sourceMapIds']
                and source_membership(archive, set(membership['sourceMapIds']), sid, check_score=True) == membership,
                'Series membership differs')
        evidence[mid] = {'valveMembership': membership}
        if mid in locator_pins:
            path = cache / f'opendota-{mid}.json'
            digest = locator_pins[mid]
            urls[mid] = verify_locator(match, read_pinned(path, digest), league=LEAGUE)
            evidence[mid].update(path=path.as_posix(), sha256=digest, corpusSha256=match['receiptSha256'])
    series = maps[target_ids[0]]['seriesId']
    require(all(tuple(evidence[mid]['valveMembership']['sourceMapIds']) == target_ids for mid in target_ids)
            and all(maps[mid]['seriesId'] != series for mid in locator_pins.keys() - set(target_ids)),
            'Frozen target series differs')
    return urls, evidence


def clock_scope(targets, donors, builds, clocks, *, build=BUILD):
    if any(builds.get(row['matchId']) != build for row in targets):
        return []
    same = [row for row in donors if builds.get(row['matchId']) == build]
    eligible = [inspect_history(target, same, clocks)[1] for target in targets]
    if not all(coverage(history, target)['covered'] for target, history in zip(targets, eligible, strict=True)):
        return []
    return sorted({row['matchId'] for history in eligible for row in history if row['matchId'] not in clocks})


def stratz_version():
    receipt = read_pinned(*VERSION_CATALOGUE)['catalog']
    require(sha(receipt['body'].encode()) == receipt['sha256'], 'STRATZ version catalogue digest differs')
    catalogue = json.loads(receipt['body'])['data']['constants']['gameVersions']
    version, = [row['id'] for row in catalogue if row['name'] == '7.38']
    return version


def review(mode):
    state, builds, clocks, profiles, audit, before, totals = profile_gap_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    plan = read_pinned(*QUEUE)
    trial = plan['firstTrial']
    require(plan['sourcePinsSha256'] == state['sourcePinsSha256'] and plan['window'] == 'train'
            and trial['seriesId'] == SERIES and trial['buildHypothesis'] == BUILD
            and tuple(row['matchId'] for row in trial['maps']) == TARGETS
            and trial['sharedTrial']['headerIds'] == sorted(LOCATORS)
            and trial['sharedTrial']['possibleClockIds'] == sorted(DONORS), 'Frozen request plan differs')

    client, profile = read_archived_profile(
        sources, build=BUILD, cache=CLIENT, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    archived_at = archive_time(max(client['steamTrackingCommitAt'], client['dotabuffCommitAt']))
    require(all(archived_at < int(maps[mid]['startedAtUs']) for mid in (*TARGETS, *DONORS))
            and BUILD not in profiles and builds.get(TARGETS[1]) == BUILD, 'Unexpected client or target anchor')
    profiles[BUILD] = profile
    urls, evidence = verified_locators(state, maps)
    headers, hashes = {}, {}
    record_headers(CACHE, urls, maps, builds, headers, hashes)
    targets, donors = [maps[mid] for mid in TARGETS], [maps[mid] for mid in DONORS]
    needed = clock_scope(targets, donors, builds, clocks)
    if mode == 'clocks':
        return {'clockIds': needed}

    version = stratz_version()
    receipts, verified = {}, {}
    load_receipts(CACHE, ['stratz-' + mid for mid in needed], receipts, hashes)
    for mid in needed:
        clock = clock_row(maps[mid], receipts['stratz-' + mid], True, league=int(LEAGUE), version=version)
        verified[mid] = clock
        clocks[mid] = {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')}

    reviews = []
    same = [row for row in donors if builds.get(row['matchId']) == BUILD]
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
            and final['strictEligibleMaps'] == audit['strictEligibleMaps'], 'Coverage outside training changed')
    result = dict(format='h3-dreamleague25-6332-review-v1', scope='exposed_development_only', window='train',
                  inputs={path.as_posix(): digest for path, digest in (QUEUE, VERSION_CATALOGUE)},
                  sourcePinsSha256=state['sourcePinsSha256'], sourceFiles=FILES,
                  profile={**client, 'heroes': len(profile)}, providerGameVersionId=version,
                  valveMembership=evidence[TARGETS[0]]['valveMembership'], replayLocators=evidence,
                  headers=headers, receiptSha256=hashes, historicalClocks=verified, targets=reviews,
                  trainingWholeSeries=dict(before=totals, after=training_whole_series(state, after)),
                  newlyCoveredMaps=gained,
                  strictEligibleMaps=dict(before=audit['strictEligibleMaps'], after=final['strictEligibleMaps']),
                  openDotaReceipts=len(urls), replayHeaders=len(headers), stratzRequests=len(needed),
                  trainingPerformed=False, deployable=False)
    if mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published 6332 report differs')
    return {key: result[key] for key in ('targets', 'newlyCoveredMaps', 'stratzRequests')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('clocks', 'write', 'verify'))
    print(json.dumps(review(parser.parse_args().mode)))
