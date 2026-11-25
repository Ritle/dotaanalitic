"""Verify the registered Nigma Galaxy–paiN Gaming batch and its remaining draft history."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_bracket_requests import BRACKETS, FIRST
from plan_h3_series_requests import LATEST, observations_through_dreamleague
from review_h3_birmingham_6726 import CLIENT, LOCATORS, PLAN, SECOND, candidate_context, client_index, event_history
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_second_batches import bracket_totals

QUEUE = ('docs/evidence/s3-04-h3-birmingham-6726.json',
         '06448fd509b354a45b2d7d9e7eb66b4dd89a25af9a441f59aeff84631e4423c2')
RECEIPTS = ('.tools/h3-evening-receipts.json','bebc233f29fee98aaf11cec41f7e5fbaa91468ad1d6da5131bd95c87f76e2951')
SERIES = '["opendota","1078673"]'
REPORT = Path('docs/evidence/s3-04-h3-birmingham-evening.json')


def registered_batch(league, window, server_build, series, receipts_pin, report_format, *, prior_reports=()):
    pins = (LATEST, FIRST, SECOND, PLAN, QUEUE, CLIENT, LOCATORS, receipts_pin, BRACKETS)
    latest, first, second, plan, queue, client, locators, receipts, brackets = [read_pinned(*p) for p in pins]
    previous = [read_pinned(*p) for p in prior_reports]
    sources = load_sources()
    require(digest(PINS.read_bytes()) == queue['sourcePinsSha256'] == plan['sourcePinsSha256'], 'Corpus changed')
    build = queue['build']
    sha = client_index(client, sources['birmSource']['indices']['6725'])
    require(build == '6726' and sha == queue['packageIndexSha256'], 'Profile source changed')
    sources['matchingBirminghamIndices'] = {build:sha}
    builds, clocks = observations_through_dreamleague(sources, latest, first, second, queue, *previous)
    event, = [e for e in queue['events'] if e['providerLeagueId'] == league and e['window'] == window]
    batch, = [b for b in event['batches'] if b['buildHypothesis'] == server_build]
    require([g['series'] for g in batch['batch']] == list(series), 'Selected batch differs from registered series')
    scoped = dict(queue, events=[dict(event, batches=[batch])])
    baseline = {w:v['frozen'] for w,v in queue['windows'].items()}
    bracket_baseline = {w:v['bracketConfirmed'] for w,v in queue['windows'].items()}
    for prior in previous:
        require(prior['sourcePinsSha256'] == queue['sourcePinsSha256']
                and baseline == {w:v['before'] for w,v in prior['windows'].items()}
                and bracket_baseline == {w:v['bracketBefore'] for w,v in prior['windows'].items()},
                'Prior batch does not continue this corpus')
        baseline = {w:v['after'] for w,v in prior['windows'].items()}
        bracket_baseline = {w:v['bracketAfter'] for w,v in prior['windows'].items()}
    report, before, after = review_batches(
        scoped, receipts, sources, builds, clocks, locators, brackets.values(), baseline, dict((*pins,*prior_reports)),
        report_format=report_format, check_score=True)
    membership = plan['membership']
    for target in report['targetSeries']:
        require(target['valveMembership']['status'] == 'complete_map_list' and
                target['valveMembership'] == membership[target['seriesKey']], 'Valve series differs from registration')
    initial, final = bracket_totals(before, membership), bracket_totals(after, membership)
    for window, counts in report['windows'].items():
        require(initial[window] == bracket_baseline[window], 'Bracket baseline changed')
        counts.update(bracketBefore=initial[window], bracketAfter=final[window])
    return report, sources, builds, clocks


def run():
    build = '6726'
    report, sources, builds, clocks = registered_batch(
        '19422', 'train', build, [SERIES], RECEIPTS, 'h3-birmingham-evening-v1')
    maps = index(sources['history']['maps'])
    target, = report['targetSeries']
    meta = index(sources['meta'])
    league, = {meta[draft['matchId']]['leagueId'] for draft in target['drafts']}
    pool = event_history(maps, meta, league, builds, build, read_pinned(*QUEUE)['requestWindowUs'])
    for draft in target['drafts']:
        mid = draft['matchId']
        if draft['build'] != build:
            continue
        remaining = candidate_context(maps[mid], pool, clocks)
        remaining['singleHistoryCandidates'] = [i for i in remaining['possibleHistory']
                                               if coverage([maps[i]], maps[mid])['covered']]
        draft['remainingEventHistory'] = remaining
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write','verify'))
    mode = parser.parse_args().mode
    result = run()
    if mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, allow_nan=False)+'\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published evening report differs')
    print(json.dumps(result['windows']))
