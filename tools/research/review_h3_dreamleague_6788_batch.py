"""Reproduce the DreamLeague 29 validation batches for builds 6788 and 6789."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_bracket_requests import covered_map_count, scheduled_requests
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import (
    VALIDATION, load_development_batch, load_receipts, prior_evidence, required_clocks, review_development_batch,
)
from review_h3_late_pilot_builds import read_pinned, require, save


EWC = ('docs/evidence/s3-04-h3-ewc-calibration-batch.json',
       '2ee6d875c890121cb0be8a3706f8306f342e631c5697e7b34c91a80ad9242931')
BUILD_6788 = ('docs/evidence/s3-04-h3-dreamleague-6788-batch.json',
              '53376d0519e314ea4d68e526f8f6f8a7b7ac752425c171b9f824080cee02da05')
LEAGUE = '19696'
BATCHES = {
    '6788': dict(series=['1097359'], headers=3, clocks=2, previous=(EWC,), coverage=VALIDATION),
    '6789': dict(series=['1097809', '1097727'], headers=6, clocks=4, previous=(EWC, BUILD_6788), coverage=BUILD_6788),
}


def run(mode, build='6788'):
    spec = BATCHES[build]
    cache = Path(f'.tools/h3-dreamleague-{build}-batch')
    output = Path(f'docs/evidence/s3-04-h3-dreamleague-{build}-batch.json')
    queue, batch = load_development_batch(LEAGUE, 'validation', build)
    require([json.loads(group['series'])[1] for group in batch['batch']] == spec['series']
            and len(batch['headerIds']) == spec['headers'] and len(batch['clockIds']) == spec['clocks'],
            'DreamLeague batch changed')
    sources = load_sources()
    require(digest(PINS.read_bytes()) == queue['sourcePinsSha256'], 'Unexpected H3 corpus')
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE)) for mid in batch['headerIds']}
    if mode == 'capture':
        capture(maps, locators, cache)

    builds, clocks, baseline = prior_evidence(sources, *spec['previous'])
    receipts, hashes = {}, {}
    load_receipts(cache, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    if mode in ('capture', 'clocks'):
        return needed

    load_receipts(cache, ('stratz-' + mid for mid in needed), receipts, hashes)
    # STRATZ version 187 describes the patch. Replay headers identify the exact build.
    inputs = spec['previous'] if build == '6788' else (*spec['previous'], EVENTS)
    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, baseline, receipts, versions={build: 187},
        inputs=inputs, report_format=f'h3-dreamleague-{build}-batch-v1')
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'validation'}

    def totals(rows):
        return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})

    previous = totals(before)
    require(previous == read_pinned(*spec['coverage'])['validationWholeSeries']['after'], 'Validation baseline differs')
    report['validationWholeSeries'] = dict(before=previous, after=totals(after))
    report['receiptSha256'] = hashes
    if build == '6789':
        targets = [row for row in after.values() if row['window'] == 'validation' and row['series'] in groups]
        ready = {row['id'] for row in targets if row['complete']}
        event, = rank_events(dict(maps=targets), read_pinned(*EVENTS), sources, builds, clocks, ready,
                             queue['series'], windows=('validation',))
        require(event['providerLeagueId'] == LEAGUE and event['observedSeries'] == len(groups),
                'Validation cohort changed')
        scheduled_requests([event], builds, clocks)
        report['nextRequestPlan'] = event
    if mode == 'write':
        save(output, report)
    else:
        require(report == json.loads(output.read_bytes()), 'Published DreamLeague report differs')
    return report['validationWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--build', choices=BATCHES, default='6788')
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.build)))
