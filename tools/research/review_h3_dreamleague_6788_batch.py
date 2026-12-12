"""Reproduce the DreamLeague 29 build 6788 validation batch."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_bracket_requests import covered_map_count
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import (
    VALIDATION, load_development_batch, load_receipts, prior_evidence, required_clocks, review_development_batch,
)
from review_h3_late_pilot_builds import read_pinned, require, save


EWC = ('docs/evidence/s3-04-h3-ewc-calibration-batch.json',
       '2ee6d875c890121cb0be8a3706f8306f342e631c5697e7b34c91a80ad9242931')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-6788-batch.json')
CACHE = Path('.tools/h3-dreamleague-6788-batch')
LEAGUE = '19696'
BUILD = '6788'


def run(mode):
    queue, batch = load_development_batch(LEAGUE, 'validation', BUILD)
    require([json.loads(group['series'])[1] for group in batch['batch']] == ['1097359']
            and len(batch['headerIds']) == 3 and len(batch['clockIds']) == 2, 'DreamLeague batch changed')
    sources = load_sources()
    require(digest(PINS.read_bytes()) == queue['sourcePinsSha256'], 'Unexpected H3 corpus')
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE)) for mid in batch['headerIds']}
    if mode == 'capture':
        capture(maps, locators, CACHE)

    builds, clocks, baseline = prior_evidence(sources, EWC)
    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    if mode in ('capture', 'clocks'):
        return needed

    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)
    # STRATZ version 187 describes the patch. Replay headers identify the exact build.
    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, baseline, receipts, versions={BUILD: 187},
        inputs=(EWC,), report_format='h3-dreamleague-6788-batch-v1')
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'validation'}

    def totals(rows):
        return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})

    previous = totals(before)
    require(previous == read_pinned(*VALIDATION)['validationWholeSeries']['after'], 'Validation baseline differs')
    report['validationWholeSeries'] = dict(before=previous, after=totals(after))
    report['receiptSha256'] = hashes
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published DreamLeague 6788 report differs')
    return report['validationWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    print(json.dumps(run(parser.parse_args().mode)))
