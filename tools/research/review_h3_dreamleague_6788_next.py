"""Verify the frozen follow-up DreamLeague 29 validation batch on build 6788."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index, load_sources, PINS
from plan_h3_bracket_requests import covered_map_count, scheduled_requests
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import add_observations
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6790_next import REPORT as PREVIOUS
from review_h3_dreamleague_6791 import LATEST
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC, LEAGUE
from review_h3_ewc_calibration_batch import (
    PLAN, load_receipts, prior_evidence, required_clocks, review_development_batch,
)
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6788'
SERIES = ('1097425', '1097380', '1097428')
BASE = (PREVIOUS, '341ba94be32c680da7443d7802e6bc6026ae04c5a49325aec1260eb8f939483d')
CACHE = Path('.tools/h3-dreamleague-6788-next')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-6788-next.json')


def select_batch(previous, queue):
    batch, = [b for b in previous['nextBatches'] if b['buildHypothesis'] == BUILD]
    require(tuple(json.loads(g['series'])[1] for g in batch['batch']) == SERIES
            and all(queue['series'][g['series']]['window'] == 'validation' for g in batch['batch'])
            and len(batch['headerIds']) == len(set(batch['headerIds'])) == 7
            and len(batch['clockIds']) == len(set(batch['clockIds'])) == 3,
            'DreamLeague 6788 follow-up differs from plan')
    return batch


def run(mode, root):
    previous, queue = (read_pinned(*pin) for pin in (BASE, PLAN))
    require(queue['sourcePinsSha256'] == previous['sourcePinsSha256'] == digest(PINS.read_bytes()),
            'H3 corpus changed')
    batch = select_batch(previous, queue)
    original, = [event for event in queue['events'] if event['providerLeagueId'] == LEAGUE
                 and event['window'] == 'validation']
    queue['events'] = [dict(original, batches=[batch])]
    sources = load_sources()
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=root) for mid in batch['headerIds']}
    builds, clocks, baseline = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    add_observations(previous, builds, clocks)
    baseline['validation'] = previous['windows']['validation']['after']
    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    if mode == 'clocks':
        return needed
    require({p.stem for p in CACHE.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)

    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, baseline, receipts, versions={BUILD: 187},
        inputs=(EWC, BUILD_6788, LATEST, EVENTS, (BASE[0].as_posix(), BASE[1])),
        report_format='h3-dreamleague-6788-next-v1')
    require(all(after[mid]['window'] == 'validation' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside validation')
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'validation'}

    def totals(rows):
        return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})

    before_validation = totals(before)
    require(before_validation == previous['validationWholeSeries']['after'], 'Validation baseline differs')
    report['validationWholeSeries'] = dict(before=before_validation, after=totals(after))
    report['windows'] = {'validation': report['windows']['validation']}
    report['partialSeries'] = [row for row in report['partialSeries'] if row['series'] in groups]
    report.update(receiptSha256=hashes, replayRequests=len(locators), stratzRequests=len(needed))

    targets = [row for row in after.values() if row['window'] == 'validation' and row['series'] in groups]
    ready = {row['id'] for row in targets if row['complete']}
    event, = [e for e in rank_events(dict(maps=targets), read_pinned(*EVENTS), sources, builds, clocks,
                                     ready, queue['series'], windows=('validation',))
              if e['providerLeagueId'] == LEAGUE]
    scheduled_requests([event], builds, clocks)
    report['nextBatches'] = event['batches']
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published validation report differs')
    return report['validationWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('clocks', 'write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.archive_root)))
