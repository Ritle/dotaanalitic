"""Verify the frozen Wallachia 8 header-only batch and reassess its history."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import BRACKET_LOCATORS, REPORT as RECOVERY_PATH, describe_batches, recovery_state
from plan_h3_series_requests import attach_locators
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_1080543 import FOLLOW_UP, PRIOR, REPORT as BIRMINGHAM_PATH
from review_h3_dreamleague_6791 import historical_pool
from review_h3_dreamleague_two_series import changed_coverage, record_evidence
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import audit_rows, load_receipts
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save


RECOVERY = (RECOVERY_PATH, 'e06d44fe1a94b1f7442084aca62a2fb4881dab633dd95ce6183fd273a261c7f4')
BIRMINGHAM = (BIRMINGHAM_PATH, 'e8a52d897777b1fd750b141503b580c403fbe0ae24c8347f511e3738abdddb18')
REPORT = Path('docs/evidence/s3-04-h3-wallachia8-headers.json')
CACHE = Path('.tools/h3-wallachia8-headers')
LEAGUE = '19543'
SHARED_HISTORY = '8780224945'
SERIES = ['1089794', '1089448', '1089026']


def select_batch(state, recovery):
    event, = [e for e in state['events'] if e['window'] == 'train' and e['providerLeagueId'] == LEAGUE]
    batch, = event['batches']
    registered, = [b for b in recovery['batches'] if b['window'] == 'train' and b['leagueId'] == LEAGUE]
    require(describe_batches([event], recovery['items']) == [registered]
            and [json.loads(group['series'])[1] for group in batch['batch']] == SERIES
            and batch['buildHypothesis'] is None and len(set(batch['headerIds'])) == 8
            and len(set(batch['clockIds'])) == 4 and not registered['missingHeaderReceipts'], 'Wallachia batch changed')
    return event, batch


def history_audit(target, possible_history, builds, clocks):
    build = builds.get(target['matchId'])
    known_build = [match for match in possible_history if build is not None and builds.get(match['matchId']) == build]
    timely, possible = inspect_history(target, known_build, clocks)
    _, same_event_upper = inspect_history(target, possible_history, clocks)
    return dict(timely=coverage(timely, target), knownBuildUpperBound=coverage(possible, target),
                sameEventUpperBound=coverage(same_event_upper, target))


def run(mode):
    recovery = read_pinned(*RECOVERY)
    previous = read_pinned(*BIRMINGHAM)
    state = recovery_state(Path('.tools'))
    require(recovery['sourcePinsSha256'] == previous['sourcePinsSha256'] == state['sourcePinsSha256'],
            'H3 corpus changed')
    event, batch = select_batch(state, recovery)
    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    indexes = read_pinned(*BRACKET_LOCATORS)
    attach_locators([event], indexes, maps)
    require(not batch['missingLocalReplayLocators'], 'Wallachia replay locators missing')
    ids = sorted(batch['headerIds'], key=lambda mid: (mid != SHARED_HISTORY, mid))
    if mode == 'capture':
        capture(maps, {mid: indexes[mid]['url'] for mid in ids}, CACHE)

    builds, clocks = state['builds'], state['clocks']
    for report in (read_pinned(*PRIOR), read_pinned(*FOLLOW_UP), previous):
        add_observations(report, builds, clocks)
    initial, before = audit_rows(sources, builds, clocks)
    require({window: value['complete'] for window, value in initial['windows'].items()}
            == {window: value['after'] for window, value in previous['windows'].items()}, 'Coverage baseline differs')
    receipts, hashes = {}, {}
    load_receipts(CACHE, ids, receipts, hashes)
    headers = {}
    for mid in ids:
        require(mid not in builds and receipts[mid]['url'] == indexes[mid]['url'], 'Replay differs from frozen plan')
        header = captured_header(mid, maps[mid], receipts[mid])
        headers[mid] = header
        if header['serverBuild'] is not None:
            record_evidence(builds, mid, header['serverBuild'])
    current, after = audit_rows(sources, builds, clocks)

    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    groups = []
    for group in batch['batch']:
        series_id = json.loads(group['series'])[1]
        members = set(group['targets'])
        membership = source_membership(archive, members, series_id, check_score=True)
        require(membership['status'] == 'complete_map_list' and state['membership'][group['series']] == membership,
                'Wallachia series changed')
        targets = []
        for mid in group['targets']:
            require(after[mid]['window'] == 'train' and after[mid]['series'] == group['series'], 'Target moved')
            donor = group['historyToVerify'].get(mid)
            build = builds.get(mid)
            pool = [match for match in historical_pool(maps, builds, build=build)
                    if meta[match['matchId']]['leagueId'] == meta[mid]['leagueId']]
            targets.append(dict(matchId=mid, startedAtUs=maps[mid]['startedAtUs'], serverBuild=build,
                                clientProfileAvailable=after[mid]['client'] is not None, plannedHistoryId=donor,
                                plannedHistoryBuild=builds.get(donor), history=history_audit(maps[mid], pool, builds, clocks)))
        groups.append(dict(seriesKey=group['series'], valveMembership=membership, targets=targets))

    prior_coverage = training_whole_series(state, before)
    require(prior_coverage == previous['trainingWholeSeries']['after'], 'Training coverage baseline differs')
    matching = {row['plannedHistoryId'] for group in groups for row in group['targets']
                if row['serverBuild'] is not None and row['serverBuild'] == row['plannedHistoryBuild']}
    require(matching <= set(batch['clockIds']), 'Compatible source differs from registered clocks')
    report = dict(format='h3-wallachia8-header-batch-v1', scope='exposed_development_only',
                  inputs={**previous['inputs'], str(BIRMINGHAM[0]): BIRMINGHAM[1], valve['file']: valve['sha256']},
                  sourcePinsSha256=state['sourcePinsSha256'], receiptSha256=hashes, headers=headers,
                  targetSeries=groups, newlyCoveredMaps=changed_coverage(before, after),
                  trainingWholeSeries=dict(before=prior_coverage, after=training_whole_series(state, after)),
                  windows={w: dict(before=value['complete'], after=current['windows'][w]['complete'])
                           for w, value in initial['windows'].items()},
                  strictEligibleMaps=current['strictEligibleMaps'], sameBuildPlannedClockIds=sorted(matching), stratzRequests=0,
                  trainingPerformed=False, outcomesScored=False, deployable=False)
    if mode == 'write':
        save(REPORT, report)
    elif mode == 'verify':
        require(report == json.loads(REPORT.read_bytes()), 'Published Wallachia report differs')
    return report['trainingWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    print(json.dumps(run(parser.parse_args().mode)))
