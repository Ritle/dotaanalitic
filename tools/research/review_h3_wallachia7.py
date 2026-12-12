"""Verify the frozen Wallachia 7 replay headers and earlier processing clocks."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import BRACKET_LOCATORS, describe_batches, recovery_state
from plan_h3_series_requests import attach_locators
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_blast6_headers import matching_donors
from review_h3_blast6_6697 import (
    BIRMINGHAM, FOLLOW_UP, HEADERS as BLAST_HEADERS, PREVIOUS as BLAST_6694, PRIOR, WALLACHIA,
)
from review_h3_blast6_6697 import (
    BUILD as BLAST_BUILD, CACHE as BLAST_CACHE, DOTABUFF, FILES, REPORT as BLAST_PATH, TRACKER,
)
from review_h3_dreamleague_6791 import historical_pool, read_archived_profile
from review_h3_dreamleague_two_series import changed_coverage, record_evidence
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save
from review_h3_wallachia8_headers import RECOVERY, history_audit


LEAGUE = '19435'
SERIES = ('1072619', '1072693', '1073989')
HEADERS = ('8720605628', '8722041512', '8722308255', '8722413679', '8722621723',
           '8722703843', '8722783850', '8727561000', '8727651209')
CACHE = Path('.tools/h3-wallachia7')
REPORT = Path('docs/evidence/s3-04-h3-wallachia7.json')
BLAST_6697 = (BLAST_PATH, '6f5395682edf5dc9761ec2bb5c62d0434ecdbe139683ff724c02cc5931a95421')


def build_baseline(state, previous):
    builds, clocks = state['builds'], state['clocks']
    for pin in (PRIOR, FOLLOW_UP, BIRMINGHAM, WALLACHIA, BLAST_HEADERS):
        add_observations({'historicalClocks': {}, **read_pinned(*pin)}, builds, clocks)
    older_history = read_pinned(*BLAST_6694)['reviewedHistory']
    for row in [older_history, *previous['reviewedHistory']]:
        mid, clock = row['matchId'], row['historicalClock']
        record_evidence(builds, mid, row['serverBuild'])
        record_evidence(clocks, mid, {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')})
    _, profiles = read_archived_profile(state['sources'], build=BLAST_BUILD, cache=BLAST_CACHE,
                                        hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    return builds, clocks, {BLAST_BUILD: profiles}


def review():
    recovery, previous = (read_pinned(*p) for p in (RECOVERY, BLAST_6697))
    state = recovery_state(Path('.tools'))
    require(state['sourcePinsSha256'] == recovery['sourcePinsSha256'] == previous['sourcePinsSha256'],
            'H3 corpus changed')
    event, = [e for e in state['events'] if e['window'] == 'train' and e['providerLeagueId'] == LEAGUE]
    batch, = event['batches']
    registered, = [b for b in recovery['batches'] if b['window'] == 'train' and b['leagueId'] == LEAGUE]
    require(describe_batches([event], recovery['items']) == [registered]
            and tuple(json.loads(group['series'])[1] for group in batch['batch']) == SERIES
            and tuple(batch['headerIds']) == HEADERS and batch['buildHypothesis'] is None, 'Wallachia plan changed')

    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    locators = read_pinned(*BRACKET_LOCATORS)
    attach_locators([event], locators, maps)
    require(not batch['missingLocalReplayLocators'], 'A frozen locator is missing')
    builds, clocks, profiles = build_baseline(state, previous)
    initial, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    require({w: row['complete'] for w, row in initial['windows'].items()}
            == {w: row['after'] for w, row in previous['windows'].items()}, 'Coverage baseline differs')

    receipts, hashes, headers = {}, {}, {}
    load_receipts(CACHE, HEADERS, receipts, hashes)
    for mid in HEADERS:
        require(mid not in builds and receipts[mid]['url'] == locators[mid]['url'], 'Replay differs from frozen plan')
        header = captured_header(mid, maps[mid], receipts[mid])
        headers[mid] = header
        if header['serverBuild'] is not None:
            record_evidence(builds, mid, header['serverBuild'])

    needed = matching_donors(batch['batch'], builds, batch['clockIds'])
    require(needed == {'8720605628', '8722041512', '8722413679'} and not needed.intersection(clocks)
            and {builds[mid] for mid in needed} == {'6719'}, 'Wallachia clock scope changed')
    load_receipts(CACHE, (f'stratz-{mid}' for mid in sorted(needed)), receipts, hashes)
    historical_clocks = {}
    for mid in sorted(needed):
        clock = clock_row(maps[mid], receipts[f'stratz-{mid}'], True, league=int(LEAGUE), version=183)
        historical_clocks[mid] = dict(clock, stratzVersionId=183)
        record_evidence(clocks, mid, {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')})

    current, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    groups = []
    for group in batch['batch']:
        key = group['series']
        membership = source_membership(archive, set(group['targets']), json.loads(key)[1], check_score=True)
        require(membership == state['membership'][key] and membership['status'] == 'complete_map_list'
                and membership['bestOf'] == 3, 'Wallachia BO3 membership changed')
        targets = []
        for mid in group['targets']:
            require(after[mid]['window'] == 'train' and after[mid]['series'] == key, 'Target moved')
            donor = group['historyToVerify'][mid]
            build = builds.get(mid)
            internal_league = meta[mid]['leagueId']
            pool = [m for m in historical_pool(maps, builds, build=build)
                    if meta[m['matchId']]['leagueId'] == internal_league]
            matching_clock = clocks.get(donor) if build is not None and build == builds.get(donor) else None
            targets.append(dict(matchId=mid, startedAtUs=maps[mid]['startedAtUs'], serverBuild=build,
                                internalLeagueId=internal_league, clientProfileAvailable=after[mid]['client'] is not None,
                                plannedHistoryId=donor, plannedHistoryBuild=builds.get(donor),
                                plannedHistoryProcessedBeforeStart=processed_before(matching_clock, int(maps[mid]['startedAtUs']))
                                if matching_clock else None, history=history_audit(maps[mid], pool, builds, clocks)))
        groups.append(dict(seriesKey=key, valveMembership=membership, targets=targets))

    baseline = training_whole_series(state, before)
    require(baseline == previous['trainingWholeSeries']['after'], 'Training coverage baseline differs')
    return dict(format='h3-wallachia7-header-batch-v1', scope='exposed_development_only',
                inputs={**previous['inputs'], str(BLAST_6697[0]): BLAST_6697[1], str(RECOVERY[0]): RECOVERY[1],
                        str(BRACKETS[0]): BRACKETS[1], str(BRACKET_LOCATORS[0]): BRACKET_LOCATORS[1], valve['file']: valve['sha256']},
                sourcePinsSha256=state['sourcePinsSha256'], receiptSha256=hashes, headers=headers,
                historicalClocks=historical_clocks, targetSeries=groups, newlyCoveredMaps=changed_coverage(before, after),
                trainingWholeSeries=dict(before=baseline, after=training_whole_series(state, after)),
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
        require(result == json.loads(REPORT.read_bytes()), 'Published Wallachia 7 report differs')
    print(json.dumps(result['trainingWholeSeries']))
