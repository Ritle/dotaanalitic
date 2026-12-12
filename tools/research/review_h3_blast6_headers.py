"""Reproduce the BLAST Slam VI replay and history audit from the frozen H3 plan."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import BRACKET_LOCATORS, describe_batches, recovery_state
from plan_h3_series_requests import attach_locators
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_1080543 import FOLLOW_UP, PRIOR
from review_h3_dreamleague_6791 import historical_pool
from review_h3_dreamleague_two_series import changed_coverage, record_evidence
from review_h3_ewc_calibration_batch import audit_rows, load_receipts
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save
from review_h3_wallachia8_headers import (
    BIRMINGHAM, RECOVERY, REPORT as WALLACHIA_PATH, history_audit,
)


LEAGUE = '19099'
SERIES = ('1061227', '1061606', '1061789')
HEADERS = ('8676133151', '8676333293', '8677862485', '8678737586')
WALLACHIA = (WALLACHIA_PATH, '35b61952fd0eaf45277071ea1558420ddbf8e9d78fdebfc2bbb996768f750b75')
CACHE = Path('.tools/h3-blast6-headers')
REPORT = Path('docs/evidence/s3-04-h3-blast6-headers.json')


def matching_donors(groups, builds, planned):
    eligible = {donor for group in groups for mid, donor in group['historyToVerify'].items()
                if builds.get(mid) is not None and builds[mid] == builds.get(donor)}
    require(eligible <= set(planned), 'Unexpected provider request')
    return eligible


def review():
    recovery, previous = (read_pinned(*pin) for pin in (RECOVERY, WALLACHIA))
    state = recovery_state(Path('.tools'))
    require(state['sourcePinsSha256'] == recovery['sourcePinsSha256'] == previous['sourcePinsSha256'],
            'H3 corpus changed')
    event, = [e for e in state['events'] if e['window'] == 'train' and e['providerLeagueId'] == LEAGUE]
    batch, = event['batches']
    registered, = [row for row in recovery['batches'] if row['window'] == 'train' and row['leagueId'] == LEAGUE]
    require(describe_batches([event], recovery['items']) == [registered]
            and tuple(json.loads(g['series'])[1] for g in batch['batch']) == SERIES
            and tuple(batch['headerIds']) == HEADERS and batch['buildHypothesis'] is None, 'BLAST plan changed')

    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    locators = read_pinned(*BRACKET_LOCATORS)
    attach_locators([event], locators, maps)
    require(not batch['missingLocalReplayLocators'], 'A frozen locator is missing')
    builds, clocks = state['builds'], state['clocks']
    for pin in (PRIOR, FOLLOW_UP, BIRMINGHAM):
        add_observations(read_pinned(*pin), builds, clocks)
    add_observations({**previous, 'historicalClocks': {}}, builds, clocks)
    initial, before = audit_rows(sources, builds, clocks)
    require({w: row['complete'] for w, row in initial['windows'].items()}
            == {w: row['after'] for w, row in previous['windows'].items()}, 'Coverage baseline differs')

    receipts, hashes, headers = {}, {}, {}
    load_receipts(CACHE, HEADERS, receipts, hashes)
    for mid in HEADERS:
        require(mid not in builds and receipts[mid]['url'] == locators[mid]['url'],
                'Replay differs from frozen plan')
        header = captured_header(mid, maps[mid], receipts[mid])
        headers[mid] = header
        if header['serverBuild'] is not None:
            record_evidence(builds, mid, header['serverBuild'])

    needed = matching_donors(batch['batch'], builds, batch['clockIds'])
    require(needed == {'8676133151'} and builds['8676133151'] == '6694' and not needed.intersection(clocks),
            'Recheck the clock request and STRATZ version for this batch')
    load_receipts(CACHE, ('stratz-' + mid for mid in sorted(needed)), receipts, hashes)
    observed_clocks = {}
    for mid in sorted(needed):
        # 183 identifies the provider response version. The Valve replay proves the exact build.
        clock = clock_row(maps[mid], receipts['stratz-' + mid], True, league=int(LEAGUE), version=183)
        observed_clocks[mid] = dict(clock, stratzVersionId=183)
        record_evidence(clocks, mid, {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')})

    current, after = audit_rows(sources, builds, clocks)
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    groups = []
    for group in batch['batch']:
        key = group['series']
        mid, = group['targets']
        membership = source_membership(archive, {mid}, json.loads(key)[1], check_score=True)
        require(membership == state['membership'][key] and membership['status'] == 'complete_map_list'
                and membership['bestOf'] == 1 and after[mid]['window'] == 'train'
                and after[mid]['series'] == key, 'BLAST BO1 membership changed')
        donor = group['historyToVerify'][mid]
        build = builds.get(mid)
        pool = [match for match in historical_pool(maps, builds, build=build)
                if meta[match['matchId']]['leagueId'] == LEAGUE]
        groups.append(dict(seriesKey=key, valveMembership=membership, matchId=mid,
                           cutoffAtUs=maps[mid]['startedAtUs'], serverBuild=build,
                           clientProfileAvailable=after[mid]['client'] is not None,
                           plannedHistoryId=donor, plannedHistoryBuild=builds.get(donor),
                           plannedHistoryProcessedBeforeStart=processed_before(clocks[donor], int(maps[mid]['startedAtUs']))
                           if donor in clocks else None, history=history_audit(maps[mid], pool, builds, clocks)))

    earlier = training_whole_series(state, before)
    require(earlier == previous['trainingWholeSeries']['after'], 'Training coverage baseline differs')
    return dict(format='h3-blast6-header-batch-v1', scope='exposed_development_only',
                inputs={**previous['inputs'], str(WALLACHIA[0]): WALLACHIA[1], valve['file']: valve['sha256']},
                sourcePinsSha256=state['sourcePinsSha256'], receiptSha256=hashes, headers=headers,
                historicalClocks=observed_clocks, targetSeries=groups, newlyCoveredMaps=changed_coverage(before, after),
                trainingWholeSeries=dict(before=earlier, after=training_whole_series(state, after)),
                windows={w: dict(before=row['complete'], after=current['windows'][w]['complete'])
                         for w, row in initial['windows'].items()},
                strictEligibleMaps=current['strictEligibleMaps'], stratzRequests=len(needed),
                trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    mode = parser.parse_args().mode
    result = review()
    if mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published BLAST report differs')
    print(json.dumps(result['trainingWholeSeries']))
