"""Verify the archived 6336 resource and history for DreamLeague 25 series 953308."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_bracket_requests import BRACKETS
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague25_discovery import (
    FOLLOW_UP, LEAGUE, REPORT as DISCOVERY, capture, follow_up_locators, record_headers,
)
from review_h3_dreamleague25_profiles import archive_time, profile_context
from review_h3_dreamleague_6791 import historical_pool, inspect_target, read_archived_profile
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6336'
CACHE = Path('.tools/h3-dreamleague25-6336')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague25-6336.json')
BASELINE = (DISCOVERY, '47926f25483df16faa0f70c858dcd987ba35b32e8f2356001174a76844411081')
TRACKER = '91e8863199deef4f448d720496b28f424739965f'
DOTABUFF = '3961c7bd59ce2657340daa64b5c06c79881b51ad'
FILES = {
    'tracker-commits.json': 'bd65d4a92c084e4582c8139bef1f8f51b6b09cadc30bcbc77c4d065bc9be61e3',
    'dotabuff-commits.json': '93a04bab4674dd5654d9b998ec7b56d9443beef0e417d062c7bc723c53f14cfd',
    'steam.inf': '231cf46ff9894c1f168d45f96b14d42d6accc16691bd36e9aae03a848ec88024',
    'pak01_dir.txt': '2f9e3816e9e9ae7fa79d9428af586ac4e11fb881cd23e7c124e4d6a2dae830a4',
    'npc_heroes.txt': '87d6bacc4a0ab09f94da1427c929d2183ebf20c7a4d8104c4937bccb4e95d0da',
}
LOCATORS = {
    '8189005792': '661c75eadd3214c0e51f66655674a86c53fc463abb4ca703d39b1c772cd5ccbb',
    '8187040217': 'c6c94790c7fd3d38987a53aa88e4b63964db22cc201d43753b46660c104343b8',
    '8191350491': '4d01c287d2865ba6d14e1bbb233b2b7c14977c7ddb1575890623ebecd3df94f8',
}


def candidate_locators(previous, state, maps):
    candidates = {mid for target in previous['followUp']['targets'] for mid in target['singleHistoryCandidates']}
    require(candidates == LOCATORS.keys(), 'Frozen replay request scope changed')
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    urls, evidence = {}, {}
    for mid, digest in LOCATORS.items():
        match = maps[mid]
        sid = match['seriesId']
        membership = state['membership'][json.dumps(['opendota', sid], separators=(',', ':'))]
        require(sid != FOLLOW_UP and mid in membership['sourceMapIds']
                and source_membership(archive, set(membership['sourceMapIds']), sid, check_score=True) == membership,
                'Unverified source series')
        path = CACHE / f'opendota-{mid}.json'
        url = verify_locator(match, read_pinned(path, digest), league=LEAGUE)
        if membership['status'] == 'complete_map_list':
            urls[mid] = url
        evidence[mid] = dict(path=path.as_posix(), sha256=digest, corpusSha256=match['receiptSha256'],
                             valveMembership=membership, selectedForReplay=mid in urls)
    return urls, evidence


def review(mode):
    previous = read_pinned(*BASELINE)
    state, builds, clocks, profiles, *_ = profile_context()
    sources = state['sources']
    maps, meta = index(sources['history']['maps']), index(sources['meta'])
    require(previous['sourcePinsSha256'] == state['sourcePinsSha256'], 'Training corpus changed')
    membership, _ = follow_up_locators(state, maps)
    require(membership == previous['followUp']['valveMembership'], 'Target series membership changed')
    for mid, row in previous['headers'].items():
        require(mid not in builds, 'Duplicate baseline header')
        builds[mid] = row['serverBuild']
    initial, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    require(training_whole_series(state, before) == previous['trainingWholeSeries']['after'],
            'Training coverage baseline changed')

    client, profile = read_archived_profile(
        sources, build=BUILD, cache=CACHE, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    available = max(client['steamTrackingCommitAt'], client['dotabuffCommitAt'])
    archive_at = archive_time(available)
    targets = [maps[mid] for mid in membership['sourceMapIds']]
    urls, locators = candidate_locators(previous, state, maps)
    if mode == 'capture':
        capture(maps, urls, CACHE, retry_transport=True)
        return {'replayHeaders': len(urls)}

    require(BUILD not in profiles, 'Duplicate client profile')
    profiles[BUILD] = profile
    headers, receipts = {}, {}
    record_headers(CACHE, urls, maps, builds, headers, receipts)
    pool = historical_pool(maps, builds, build=BUILD)
    reviews = []
    for target in targets:
        detail = inspect_target(target, pool, meta, builds, clocks, profile, archive_at, build=BUILD)
        _, possible = inspect_history(target, pool, clocks)
        after_archive = [match for match in possible if int(match['startedAtUs']) >= archive_at]
        archive_window = coverage(after_archive, target)
        confirmed = coverage([maps[mid] for mid in detail['confirmedHistoryIds']], target)
        require(not confirmed['covered'], 'Confirmed build history requires a clock review')
        reviews.append({**detail, 'archiveWindowUpperBound': archive_window, 'confirmedBuildPotential': confirmed})

    final, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    result = dict(format='h3-dreamleague25-6336-review-v1', scope='exposed_development_only',
                  inputs={BASELINE[0].as_posix(): BASELINE[1]}, sourcePinsSha256=state['sourcePinsSha256'],
                  profile={**client, 'heroes': len(profile)}, sourceFiles=FILES,
                  archiveSearchStartAt=available, valveMembership=membership,
                  recoveredLocators=locators, headers=headers, receiptSha256=receipts, targets=reviews,
                  trainingWholeSeries=dict(before=training_whole_series(state, before),
                                           after=training_whole_series(state, after)),
                  strictEligibleMaps=dict(before=initial['strictEligibleMaps'], after=final['strictEligibleMaps']),
                  openDotaReceipts=len(locators), replayHeaders=len(headers), stratzRequests=0,
                  trainingPerformed=False, deployable=False)
    if mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published 6336 report differs')
    return {key: result[key] for key in ('profile', 'targets', 'stratzRequests')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    print(json.dumps(review(parser.parse_args().mode)))
