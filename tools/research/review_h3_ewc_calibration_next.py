"""Verify the second EWC calibration batch against the frozen H3 plan."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index, load_sources, PINS
from plan_h3_bracket_requests import covered_map_count, scheduled_requests
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6791 import LATEST
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC
from review_h3_ewc_calibration_batch import (
    BUILD, LEAGUE, PLAN, load_receipts, prior_evidence, required_clocks, review_development_batch,
)
from review_h3_late_pilot_builds import read_pinned, require, save


CACHE = Path('.tools/h3-ewc-calibration-next')
REPORT = Path('docs/evidence/s3-04-h3-ewc-calibration-next.json')
SERIES = ('1118572', '1118650', '1118714')


def follow_up(previous, frozen):
    event = previous['nextRequestPlan']
    batch = event['batches'][0]
    require(event['window'] == 'calibration' and event['providerLeagueId'] == LEAGUE
            and batch['buildHypothesis'] == BUILD
            and tuple(json.loads(g['series'])[1] for g in batch['batch']) == SERIES
            and len(batch['headerIds']) == len(set(batch['headerIds'])) == 6
            and len(batch['clockIds']) == len(set(batch['clockIds'])) == 2,
            'EWC follow-up differs from plan')
    return dict(frozen, events=[dict(event, batches=[batch])]), batch


def calibration_totals(queue, rows):
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'calibration'}
    return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})


def review(root):
    previous = read_pinned(*EWC)
    queue, batch = follow_up(previous, read_pinned(*PLAN))
    require(queue['sourcePinsSha256'] == previous['sourcePinsSha256'] == digest(PINS.read_bytes()),
            'H3 corpus changed')
    sources = load_sources()
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=root) for mid in batch['headerIds']}
    builds, clocks, baseline = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)
    require({p.stem for p in CACHE.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')

    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, baseline, receipts, versions={BUILD: 188},
        inputs=(EWC, BUILD_6788, LATEST, EVENTS), report_format='h3-ewc-calibration-next-v1')
    before_calibration = calibration_totals(queue, before)
    require(before_calibration == previous['calibrationWholeSeries']['after'], 'Calibration baseline differs')
    require(all(after[mid]['window'] == 'calibration' for mid in report['newlyCoveredMaps']),
            'Unexpected coverage gain outside calibration')
    report['calibrationWholeSeries'] = dict(before=before_calibration, after=calibration_totals(queue, after))
    report['receiptSha256'] = hashes
    report['replayRequests'] = len(locators)
    report['stratzRequests'] = len(needed)
    report['unexpectedBuilds'] = {mid: row['serverBuild'] for mid, row in report['headers'].items()
                                  if row['serverBuild'] != BUILD}
    # This replay uses the pinned EWC baseline. Newer training-only profiles stay in their own reports.
    report['windows'] = {'calibration': report['windows']['calibration']}
    report['partialSeries'] = [row for row in report['partialSeries'] if row['series'] in queue['series']
                               and queue['series'][row['series']]['window'] == 'calibration']
    targets = [row for row in after.values() if row['window'] == 'calibration' and row['series'] in queue['series']]
    ready = {row['id'] for row in targets if row['complete']}
    event, = [event for event in rank_events(dict(maps=targets), read_pinned(*EVENTS), sources, builds, clocks,
                                             ready, queue['series'], windows=('calibration',))
              if event['providerLeagueId'] == LEAGUE]
    scheduled_requests([event], builds, clocks)
    if event['batches']:
        next_batch = event['batches'][0]
        report['nextBatch'] = next_batch
        report['nextReplayLocators'] = {
            mid: dict(url=archived_replay_url(maps[mid], int(LEAGUE), archive_root=root),
                      sourceSha256=maps[mid]['receiptSha256']) for mid in next_batch['headerIds']
        }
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
