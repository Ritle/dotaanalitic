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


def run():
    pins = (LATEST, FIRST, SECOND, PLAN, QUEUE, CLIENT, LOCATORS, RECEIPTS, BRACKETS)
    latest, first, second, plan, queue, client, locators, receipts, brackets = [read_pinned(*p) for p in pins]
    sources = load_sources()
    require(digest(PINS.read_bytes()) == queue['sourcePinsSha256'] == plan['sourcePinsSha256'], 'Corpus changed')
    build = queue['build']
    sha = client_index(client, sources['birmSource']['indices']['6725'])
    require(build == '6726' and sha == queue['packageIndexSha256'], 'Profile source changed')
    sources['matchingBirminghamIndices'] = {build:sha}
    builds, clocks = observations_through_dreamleague(sources, latest, first, second, queue)
    event, = [e for e in queue['events'] if e['providerLeagueId'] == '19422' and e['window'] == 'train']
    batch, = [b for b in event['batches'] if b['buildHypothesis'] == build]
    group, = batch['batch']
    require(group['series'] == SERIES, 'Selected batch differs from registered series')
    scoped = dict(queue, events=[dict(event, batches=[batch])])
    baseline = {w:v['frozen'] for w,v in queue['windows'].items()}
    report, before, after = review_batches(
        scoped, receipts, sources, builds, clocks, locators, brackets.values(), baseline, dict(pins),
        report_format='h3-birmingham-evening-v1', check_score=True)
    target, = report['targetSeries']
    membership = plan['membership']
    require(target['valveMembership']['status'] == 'complete_map_list' and
            target['valveMembership'] == membership[SERIES], 'Valve series differs from registration')
    initial, final = bracket_totals(before, membership), bracket_totals(after, membership)
    for window, counts in report['windows'].items():
        require(initial[window] == queue['windows'][window]['bracketConfirmed'], 'Bracket baseline changed')
        counts.update(bracketBefore=initial[window], bracketAfter=final[window])
    maps = index(sources['history']['maps'])
    pool = event_history(maps, index(sources['meta']), event['leagueId'], builds, build, queue['requestWindowUs'])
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
