"""Verify the frozen Birmingham 1080543 batch and gate its historical queries."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import recovery_state
from plan_h3_series_requests import attach_locators
from review_h3_birmingham_1078322 import (
    PRIOR, REPORT as FOLLOW_UP_PATH, add_observations, training_whole_series,
)
from review_h3_birmingham_6725_batch import BIRMINGHAM_LOCATORS, LEAGUE, next_birmingham_batches
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts, required_clocks
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require, save


FOLLOW_UP = (FOLLOW_UP_PATH, '0c8790f6aaf3b8d18201cff0be0a8e69c8acc152bf517bae4f22ac6a455945ab')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-1080543.json')
CACHE = Path('.tools/h3-birmingham-1080543')
SERIES = '["opendota","1080543"]'
BUILD = '6726'


def select_batch(previous):
    planned = previous['nextBirmingham']
    batch, = [b for b in planned['batches'] if b['buildHypothesis'] == BUILD and SERIES in b['series']]
    group = planned['seriesPlans'][SERIES]
    headers = group['newHeaderIds']
    clocks = group['newClockIds']
    require(batch['leagueId'] == LEAGUE and batch['window'] == 'train'
            and group['series'] == SERIES and len(set(headers)) == 5 and len(set(clocks)) == 2
            and set(headers) <= set(batch['headerIds']) - set(batch['missingHeaderReceipts'])
            and set(clocks) <= set(batch['plannedClockIds']), 'Birmingham follow-up differs from plan')
    return dict(providerLeagueId=LEAGUE, window='train',
                batches=[dict(buildHypothesis=BUILD, batch=[group], headerIds=headers, clockIds=clocks)])


def run(mode):
    previous = read_pinned(*FOLLOW_UP)
    state = recovery_state(Path('.tools'))
    require(previous['sourcePinsSha256'] == state['sourcePinsSha256'], 'H3 corpus changed')
    event = select_batch(previous)
    batch, = event['batches']
    group, = batch['batch']
    sources = state['sources']
    maps = index(sources['history']['maps'])
    locations = read_pinned(*BIRMINGHAM_LOCATORS)
    attach_locators([event], locations, maps)
    require(not batch['missingLocalReplayLocators'], 'Birmingham replay locators missing')
    locators = {mid: locations[mid]['url'] for mid in batch['headerIds']}
    if mode == 'capture':
        capture(maps, locators, CACHE)

    builds, clocks = state['builds'], state['clocks']
    add_observations(read_pinned(*PRIOR), builds, clocks)
    add_observations(previous, builds, clocks)
    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    if mode in ('capture', 'clocks'):
        return needed

    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)
    baseline = {window: counts['after'] for window, counts in previous['windows'].items()}
    report, before, after = review_batches(
        dict(events=[event], sourcePinsSha256=state['sourcePinsSha256']), receipts, sources, builds, clocks, locations,
        [read_pinned(*BRACKETS)[LEAGUE]], baseline, {**previous['inputs'], str(FOLLOW_UP[0]): FOLLOW_UP[1]},
        report_format='h3-birmingham-1080543-batch-v1', check_score=True, versions={LEAGUE: {BUILD: 184}})
    reviewed, = report['targetSeries']
    require(reviewed['valveMembership'] == state['membership'][SERIES]
            and reviewed['valveMembership']['status'] == 'complete_map_list', 'Birmingham series changed')
    prior_coverage = training_whole_series(state, before)
    require(prior_coverage == previous['trainingWholeSeries']['after'], 'Training coverage baseline differs')
    report['trainingWholeSeries'] = dict(before=prior_coverage, after=training_whole_series(state, after))
    report['receiptSha256'] = hashes
    report['plannedHistoryBuilds'] = {mid: builds.get(mid) for mid in sorted(set(group['historyToVerify'].values()))}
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
