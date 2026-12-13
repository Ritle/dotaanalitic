"""Reproduce the EWC calibration check for series 1118588."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index, load_sources, PINS
from review_h3_birmingham_1078322 import add_observations
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6791 import LATEST
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC
from review_h3_ewc_calibration_batch import (
    BUILD, LEAGUE, PLAN, load_receipts, prior_evidence, required_clocks, review_development_batch,
)
from review_h3_ewc_calibration_next import REPORT as PREVIOUS, calibration_totals
from review_h3_late_pilot_builds import read_pinned, require, save


BASE = (PREVIOUS, '9cc1303959e5b7cd1d3a3a69ca11e1fb9d41eaf60cacc3eb3226ae8f603e9719')
CACHE = Path('.tools/h3-ewc-1118588')
REPORT = Path('docs/evidence/s3-04-h3-ewc-1118588.json')
SERIES = '1118588'


def frozen_batch(previous, queue):
    batch = previous['nextBatch']
    group, = batch['batch']
    require(json.loads(group['series']) == ['opendota', SERIES]
            and queue['series'][group['series']]['window'] == 'calibration'
            and batch['buildHypothesis'] == BUILD
            and len(batch['headerIds']) == len(set(batch['headerIds'])) == 2
            and set(batch['headerIds']) == set(group['targets']) == set(previous['nextReplayLocators'])
            and len(batch['clockIds']) == len(set(batch['clockIds'])) == 2
            and set(batch['clockIds']) == set(group['historyToVerify'].values()), 'EWC series request changed')
    return batch


def review(root):
    previous, queue = (read_pinned(*pin) for pin in (BASE, PLAN))
    require(queue['sourcePinsSha256'] == previous['sourcePinsSha256'] == digest(PINS.read_bytes()),
            'H3 corpus changed')
    batch = frozen_batch(previous, queue)
    original, = [event for event in queue['events'] if event['providerLeagueId'] == LEAGUE
                 and event['window'] == 'calibration']
    queue['events'] = [dict(original, batches=[batch])]
    sources = load_sources()
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=root) for mid in batch['headerIds']}
    require({mid: dict(url=url, sourceSha256=maps[mid]['receiptSha256']) for mid, url in locators.items()}
            == previous['nextReplayLocators'], 'Frozen replay locator differs')

    builds, clocks, baseline = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    add_observations(previous, builds, clocks)
    baseline['calibration'] = previous['windows']['calibration']['after']
    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    require({p.stem for p in CACHE.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    require(all(maps[mid]['seriesId'] != SERIES for mid in needed), 'Target series used as history')
    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)

    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, baseline, receipts, versions={BUILD: 188},
        inputs=(EWC, BUILD_6788, LATEST, (BASE[0].as_posix(), BASE[1])), report_format='h3-ewc-1118588-v1',
    )
    before_calibration = calibration_totals(queue, before)
    require(before_calibration == previous['calibrationWholeSeries']['after'], 'Calibration count changed')
    require(all(after[mid]['window'] == 'calibration' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside calibration')
    report['calibrationWholeSeries'] = dict(before=before_calibration, after=calibration_totals(queue, after))
    report['windows'] = {'calibration': report['windows']['calibration']}
    report['partialSeries'] = [row for row in report['partialSeries'] if row['series'] in queue['series']
                               and queue['series'][row['series']]['window'] == 'calibration']
    report.update(receiptSha256=hashes, replayRequests=len(locators), stratzRequests=len(needed))
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = review(args.archive_root)
    if args.mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published calibration report differs')
    print(json.dumps(result['calibrationWholeSeries']))
