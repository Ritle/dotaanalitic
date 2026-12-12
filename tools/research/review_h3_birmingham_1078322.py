"""Verify the alternate history for Birmingham series 1078322 on build 6725."""
import argparse
import json
from pathlib import Path

from plan_h3_bracket_requests import BRACKETS, covered_map_count
from plan_h3_receipt_recovery import recovery_state
from review_h3_birmingham_6725_batch import (
    BIRMINGHAM_LOCATORS, BUILD, LEAGUE, REPORT as PRIOR_PATH, next_birmingham_batches,
)
from review_h3_dreamleague_two_series import record_evidence
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require, save


PRIOR = (PRIOR_PATH, '6c889d3bb506353d7e332a0ad76c0532c57fe241d9c13b4d4b020ecb093af6a5')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-1078322.json')
CACHE = Path('.tools/h3-birmingham-1078322')
SERIES = '["opendota","1078322"]'
TARGET = '8741326557'
HISTORY = '8740715037'


def follow_up_event(prior):
    proposed = prior['nextBirmingham']
    batch, = [b for b in proposed['batches'] if b['buildHypothesis'] == BUILD and SERIES in b['series']]
    group = proposed['seriesPlans'][SERIES]
    require(batch['leagueId'] == LEAGUE and batch['window'] == 'train'
            and group['series'] == SERIES and group['pending'] == [TARGET]
            and group['historyToVerify'] == {TARGET: HISTORY}
            and not group['newHeaderIds'] and group['newClockIds'] == [HISTORY],
            'Birmingham follow-up differs from plan')
    return dict(providerLeagueId=LEAGUE, window='train',
                batches=[dict(buildHypothesis=BUILD, batch=[group], headerIds=[], clockIds=[HISTORY])])


def add_observations(report, builds, clocks):
    for mid, header in report['headers'].items():
        if header['serverBuild'] is not None:
            record_evidence(builds, mid, header['serverBuild'])
    for mid, clock in report['historicalClocks'].items():
        record_evidence(clocks, mid, {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')})


def review():
    prior = read_pinned(*PRIOR)
    state = recovery_state(Path('.tools'))
    require(prior['sourcePinsSha256'] == state['sourcePinsSha256'], 'H3 corpus changed')
    event = follow_up_event(prior)
    builds, clocks = state['builds'], state['clocks']
    add_observations(prior, builds, clocks)
    require(builds.get(TARGET) == builds.get(HISTORY) == BUILD and HISTORY not in clocks,
            'History build or clock already differs')

    receipts, hashes = {}, {}
    load_receipts(CACHE, ['stratz-' + HISTORY], receipts, hashes)
    valve = read_pinned(*BRACKETS)[LEAGUE]
    baseline = {window: counts['after'] for window, counts in prior['windows'].items()}
    inputs = {**prior['inputs'], str(PRIOR[0]): PRIOR[1]}
    report, before, after = review_batches(
        dict(events=[event], sourcePinsSha256=state['sourcePinsSha256']), receipts, state['sources'], builds, clocks,
        {}, [valve], baseline, inputs, report_format='h3-birmingham-1078322-follow-up-v1',
        check_score=True, versions={LEAGUE: {BUILD: 183}})
    reviewed, = report['targetSeries']
    membership = state['membership']
    require(reviewed['valveMembership'] == membership[SERIES]
            and reviewed['valveMembership']['status'] == 'complete_map_list', 'Birmingham series changed')
    previous = training_whole_series(state, before)
    require(previous == prior['trainingWholeSeries']['after'], 'Training coverage baseline differs')
    report['trainingWholeSeries'] = dict(before=previous, after=training_whole_series(state, after))
    report['receiptSha256'] = hashes
    report['nextBirmingham'] = next_birmingham_batches(state, after, read_pinned(*BIRMINGHAM_LOCATORS))
    return report


def training_whole_series(state, rows):
    groups = {}
    for row in state['targets']:
        if row['window'] == 'train':
            groups.setdefault(row['series'], set()).add(row['id'])
    ready = {mid for mid, row in rows.items() if row['complete']}
    return covered_map_count(groups, state['membership'], ready)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    mode = parser.parse_args().mode
    report = review()
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published Birmingham follow-up differs')
    print(json.dumps(report['trainingWholeSeries']))
