"""Verify the Birmingham batch selected by the frozen H3 receipt recovery plan."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import BRACKETS, covered_map_count, scheduled_requests
from plan_h3_receipt_recovery import (
    BIRMINGHAM_LOCATORS, BRACKET_LOCATORS, REPORT as RECOVERY_PATH, describe_batches, recovery_rows, recovery_state,
)
from plan_h3_series_requests import EVENTS, attach_locators, rank_events
from review_h3_birmingham_6726 import CLIENT
from review_h3_dreamleague_validation_batch import BASELINE, capture
from review_h3_ewc_calibration_batch import VALIDATION, load_receipts, required_clocks
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require, save


RECOVERY = (RECOVERY_PATH, 'e06d44fe1a94b1f7442084aca62a2fb4881dab633dd95ce6183fd273a261c7f4')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-6725-batch.json')
CACHE = Path('.tools/h3-birmingham-6725-batch')
LEAGUE = '19422'
BUILD = '6725'


def select_batch(state, recovery):
    event, = [e for e in state['events'] if e['window'] == 'train' and e['providerLeagueId'] == LEAGUE]
    batch, = [b for b in event['batches'] if b['buildHypothesis'] == BUILD]
    scoped = dict(event, batches=[batch])
    pinned, = [b for b in recovery['batches'] if b['leagueId'] == LEAGUE and b['buildHypothesis'] == BUILD]
    require(describe_batches([scoped], recovery['items']) == [pinned]
            and [json.loads(g['series'])[1] for g in batch['batch']] == ['1078322', '1078096', '1078249']
            and len(batch['headerIds']) == 5 and len(batch['clockIds']) == 3
            and not pinned['missingHeaderReceipts'], 'Birmingham recovery batch changed')
    return scoped, batch


def next_birmingham_batches(state, after, locations):
    maps = index(state['sources']['history']['maps'])
    catalogue = read_pinned(*EVENTS)
    league, = [entry['leagueId'] for entry in catalogue['events'] if entry['providerLeagueId'] == LEAGUE]
    meta = index(state['sources']['meta'])
    targets = [row for row in after.values() if row['window'] == 'train' and meta[row['id']]['leagueId'] == league]
    ready = {row['id'] for row in targets if row['complete']}
    events = rank_events(dict(maps=targets), catalogue, state['sources'], state['builds'], state['clocks'],
                         ready, state['membership'], windows=('train',))
    scheduled_requests(events, state['builds'], state['clocks'])
    recovery = recovery_rows(events, maps, [locations, read_pinned(*BRACKET_LOCATORS)], Path('.tools'))
    return dict(batches=describe_batches(events, recovery), items=recovery,
                seriesPlans={group['series']: group for event in events for batch in event['batches']
                             for group in batch['batch']})


def run(mode):
    recovery = read_pinned(*RECOVERY)
    state = recovery_state(Path('.tools'))
    require(recovery['sourcePinsSha256'] == state['sourcePinsSha256'], 'H3 corpus changed')
    event, batch = select_batch(state, recovery)
    sources = state['sources']
    maps = index(sources['history']['maps'])
    locations = read_pinned(*BIRMINGHAM_LOCATORS)
    attach_locators([event], locations, maps)
    require(not batch['missingLocalReplayLocators'], 'Birmingham replay locators missing')
    locators = {mid: locations[mid]['url'] for mid in batch['headerIds']}
    if mode == 'capture':
        capture(maps, locators, CACHE)

    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    builds, clocks = state['builds'], state['clocks']
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    if mode in ('capture', 'clocks'):
        return needed

    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)
    valve = read_pinned(*BRACKETS)[LEAGUE]
    inputs = {**state['inputs'], **dict((*BASELINE, VALIDATION, CLIENT, BRACKETS, BIRMINGHAM_LOCATORS, BRACKET_LOCATORS)),
              str(RECOVERY[0]): RECOVERY[1]}
    report, before, after = review_batches(
        dict(events=[event], sourcePinsSha256=state['sourcePinsSha256']), receipts, sources, builds, clocks,
        locations, [valve], state['baseline'], inputs, report_format='h3-birmingham-6725-batch-v1',
        check_score=True, versions={LEAGUE: {BUILD: 183}})
    membership = state['membership']
    for group in report['targetSeries']:
        actual = group['valveMembership']
        expected = membership[group['seriesKey']]
        require(actual['status'] == 'complete_map_list' and actual == expected, 'Birmingham series changed')
    groups = {}
    for row in state['targets']:
        if row['window'] == 'train':
            groups.setdefault(row['series'], set()).add(row['id'])

    def totals(rows):
        return covered_map_count(groups, membership, {mid for mid, row in rows.items() if row['complete']})

    previous = totals(before)
    require(previous == recovery['windows']['train']['covered'], 'Training coverage baseline differs')
    report['trainingWholeSeries'] = dict(before=previous, after=totals(after))
    report['receiptSha256'] = hashes
    report['nextBirmingham'] = next_birmingham_batches(state, after, locations)
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published Birmingham report differs')
    return report['trainingWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    print(json.dumps(run(parser.parse_args().mode)))
