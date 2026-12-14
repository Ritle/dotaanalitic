"""Review the next DreamLeague 25 series with previously unknown replay builds."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import describe_batches, recovery_rows
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_birmingham_6725_follow_up import training_events
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague25_profiles import DISCOVERY, LOCATORS, OUTPUT, profile_context
from review_h3_dreamleague_6791 import historical_pool
from review_h3_dreamleague_two_series import record_evidence
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save


PROFILE = (OUTPUT, 'fab7b76af532ff83c3fea927fc09ed38a1b4ac732dedeeaae9cb4e29a57bdb52')
LOCATOR_PIN = (LOCATORS, 'c35cacf2188317d3fe8c11ca9e1707e55c9e8ca0a1c56da85eaa416cc613fcac')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague25-build-discovery.json')
LEAGUE = '17765'
SERIES = ('953894', '954165', '952776')
FOLLOW_UP = '953308'
FOLLOW_CACHE = Path('.tools/h3-dreamleague25-953308')
FOLLOW_PINS = {
    '8192853077': '91dae82061c4b07b26a74e08704bf709a81f0193ca3d130229ba9805441d0cd3',
    '8192947707': 'a85bb74a07f70d6b49d03494e7a6554357a6cd3586b7e0a88e7899874f68e33d',
}


def follow_up_locators(state, maps):
    key = json.dumps(['opendota', FOLLOW_UP], separators=(',', ':'))
    membership = state['membership'][key]
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(str(archive['info']['league_id']) == LEAGUE and valve['status'] == 200
            and membership['status'] == 'complete_map_list'
            and source_membership(archive, set(FOLLOW_PINS), FOLLOW_UP, check_score=True) == membership,
            'Follow-up series membership differs')
    urls = {mid: verify_locator(maps[mid], read_pinned(FOLLOW_CACHE / f'opendota-{mid}.json', digest), league=LEAGUE)
            for mid, digest in FOLLOW_PINS.items()}
    return membership, urls


def record_headers(cache, urls, maps, builds, headers, hashes):
    receipts = {}
    load_receipts(cache, urls, receipts, hashes)
    for mid in sorted(urls):
        require(receipts[mid]['url'] == urls[mid] and mid not in builds, 'Unexpected replay receipt')
        headers[mid] = captured_header(mid, maps[mid], receipts[mid])
        build = headers[mid]['serverBuild']
        require(build is not None, f'Replay build unavailable for {mid}')
        record_evidence(builds, mid, build)


def review(mode, archive_root):
    frozen, index_receipt = read_pinned(*PROFILE), read_pinned(*LOCATOR_PIN)
    state, builds, clocks, profiles, *_ = profile_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    require(frozen['sourcePinsSha256'] == state['sourcePinsSha256'], 'Training corpus changed')
    batch, = [b for b in frozen['after']['batches'] if b['buildHypothesis'] is None]
    planned, = [b for b in frozen['trainingBatches'] if b['leagueId'] == LEAGUE and b['buildHypothesis'] is None]
    groups = batch['batch']
    locators = index_receipt['locators']
    header_ids = batch['headerIds']
    require(tuple(json.loads(g['series'])[1] for g in groups) == SERIES
            and [g['series'] for g in groups] == planned['series']
            and len(header_ids) == len(set(header_ids)) == 12
            and header_ids == planned['headerIds'] and set(header_ids) == set(locators)
            and batch['clockIds'] == planned['plannedClockIds'], 'Discovery request scope changed')
    urls = {}
    for mid, locator in locators.items():
        row = maps[mid]
        require(locator['corpusSha256'] == row['receiptSha256'], 'Replay locator corpus differs')
        urls[mid] = verify_locator(row, read_pinned(locator['path'], locator['sha256']), league=LEAGUE)
    follow_membership, follow_urls = follow_up_locators(state, maps)
    if mode == 'capture':
        capture(maps, urls, DISCOVERY, retry_transport=True)
        capture(maps, follow_urls, FOLLOW_CACHE, retry_transport=True)
        return {'replayHeaders': len(header_ids) + len(follow_urls)}

    initial, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    require(training_whole_series(state, before) == frozen['trainingWholeSeries']['after'], 'Training baseline differs')
    headers, hashes = {}, {}
    record_headers(DISCOVERY, urls, maps, builds, headers, hashes)
    record_headers(FOLLOW_CACHE, follow_urls, maps, builds, headers, hashes)

    reviews = []
    for group in groups:
        membership = state['membership'][group['series']]
        require(membership['status'] == 'complete_map_list' and membership['sourceMapIds'] == group['targets']
                and all(locators[mid]['valveMembership'] == membership for mid in group['targets']),
                'Series membership changed')
        for mid, donor in sorted(group['historyToVerify'].items()):
            require(maps[mid]['seriesId'] != maps[donor]['seriesId'], 'History shares the target series')
            target_build, history_build = builds.get(mid), builds.get(donor)
            reviews.append(dict(matchId=mid, seriesId=maps[mid]['seriesId'], historyId=donor,
                                targetBuild=target_build, historyBuild=history_build,
                                sameBuild=target_build is not None and target_build == history_build))
    require(not any(row['sameBuild'] for row in reviews), 'Same-build history needs a separate clock review')

    follow_build, = {builds.get(mid) for mid in follow_urls}
    require(follow_build is not None, 'Missing confirmed follow-up build')
    meta = index(sources['meta'])
    follow_league = meta[next(iter(follow_urls))]['leagueId']
    pool = [m for m in historical_pool(maps, builds, build=follow_build)
            if meta[m['matchId']]['leagueId'] == follow_league]
    follow_search = []
    for mid in follow_membership['sourceMapIds']:
        target = maps[mid]
        _, possible = inspect_history(target, pool, clocks)
        confirmed = [m for m in possible if builds.get(m['matchId']) == follow_build]
        confirmed_cover = coverage(confirmed, target)
        require(not confirmed_cover['covered'], 'Confirmed build history requires a clock review')
        follow_search.append(dict(matchId=mid, confirmedBuildPotential=confirmed_cover,
                                  singleHistoryCandidates=[m['matchId'] for m in possible
                                                           if coverage([m], target)['covered']]))

    current, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    events = training_events(state, after, builds, clocks, profiles)
    result = dict(format='h3-dreamleague25-build-discovery-v1', scope='exposed_development_only',
                  inputs={path.as_posix(): digest for path, digest in (PROFILE, LOCATOR_PIN)},
                  sourcePinsSha256=state['sourcePinsSha256'], headers=headers, receiptSha256=hashes,
                  comparisons=reviews, replayRequests=len(headers), stratzRequests=0,
                  followUp=dict(seriesId=FOLLOW_UP, valveMembership=follow_membership, serverBuild=follow_build,
                                archiveProfileAvailable=follow_build in profiles,
                                openDotaReceiptSha256=FOLLOW_PINS, targets=follow_search),
                  windows={name: dict(before=row['complete'], after=current['windows'][name]['complete'])
                           for name, row in initial['windows'].items()},
                  trainingWholeSeries=dict(before=training_whole_series(state, before),
                                           after=training_whole_series(state, after)),
                  trainingBatches=describe_batches(events, recovery_rows(events, maps, [], archive_root)),
                  nextDreamLeague25Plan=next(e for e in events if e['providerLeagueId'] == LEAGUE),
                  strictEligibleMaps=current['strictEligibleMaps'], trainingPerformed=False, deployable=False)
    if mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published discovery report differs')
    return {'trainingWholeSeries': result['trainingWholeSeries']['after'], 'stratzRequests': 0}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(review(args.mode, args.archive_root)))
