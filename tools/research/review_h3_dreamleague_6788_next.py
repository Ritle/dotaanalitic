"""Verify the frozen follow-up DreamLeague 29 validation batch on build 6788."""
import argparse
from dataclasses import dataclass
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
FOLLOW_UP = (REPORT, '5352ad6829ee3be0671febb5c1db801717f5da293e06b3efdc4c27994487cd36')
ALTERNATE_BASE = (
    Path('docs/evidence/s3-04-h3-dreamleague-6788-follow-up.json'),
    '361228c4f8161a4ffe3451f8de2340752c61071d6d601599de30eb359e67450a',
)


@dataclass(frozen=True)
class ValidationBatch:
    prior_reports: tuple[tuple[Path, str], ...]
    series: tuple[str, ...]
    header_count: int
    clock_count: int
    cache: Path
    output: Path
    report_format: str


BATCHES = {
    'next': ValidationBatch((BASE,), SERIES, 7, 3, CACHE, REPORT, 'h3-dreamleague-6788-next-v1'),
    'follow-up': ValidationBatch(
        (BASE, FOLLOW_UP), ('1097382', '1097380', '1097426'), 5, 3,
        Path('.tools/h3-dreamleague-6788-follow-up'),
        Path('docs/evidence/s3-04-h3-dreamleague-6788-follow-up.json'),
        'h3-dreamleague-6788-follow-up-v1',
    ),
    'alternate': ValidationBatch(
        (BASE, FOLLOW_UP, ALTERNATE_BASE), ('1097426', '1097380', '1097428'), 2, 4,
        Path('.tools/h3-dreamleague-6788-alternate'),
        Path('docs/evidence/s3-04-h3-dreamleague-6788-alternate.json'),
        'h3-dreamleague-6788-alternate-v1',
    ),
}


def select_batch(previous, queue, spec=BATCHES['next']):
    batch, = [b for b in previous['nextBatches'] if b['buildHypothesis'] == BUILD]
    require(tuple(json.loads(g['series'])[1] for g in batch['batch']) == spec.series
            and all(queue['series'][g['series']]['window'] == 'validation' for g in batch['batch'])
            and len(batch['headerIds']) == len(set(batch['headerIds'])) == spec.header_count
            and len(batch['clockIds']) == len(set(batch['clockIds'])) == spec.clock_count,
            'DreamLeague 6788 follow-up differs from plan')
    return batch


def run(mode, root, spec=BATCHES['next']):
    prior_reports = [read_pinned(*pin) for pin in spec.prior_reports]
    previous = prior_reports[-1]
    queue = read_pinned(*PLAN)
    require(queue['sourcePinsSha256'] == digest(PINS.read_bytes())
            and all(r['sourcePinsSha256'] == queue['sourcePinsSha256'] for r in prior_reports),
            'H3 corpus changed')
    batch = select_batch(previous, queue, spec)
    original, = [event for event in queue['events'] if event['providerLeagueId'] == LEAGUE
                 and event['window'] == 'validation']
    queue['events'] = [dict(original, batches=[batch])]
    sources = load_sources()
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=root) for mid in batch['headerIds']}
    builds, clocks, baseline = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    for report in prior_reports:
        add_observations(report, builds, clocks)
    baseline['validation'] = previous['windows']['validation']['after']
    receipts, hashes = {}, {}
    load_receipts(spec.cache, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    if mode == 'clocks':
        return needed
    require({p.stem for p in spec.cache.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(spec.cache, ('stratz-' + mid for mid in needed), receipts, hashes)

    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, baseline, receipts, versions={BUILD: 187},
        inputs=(EWC, BUILD_6788, LATEST, EVENTS, *((path.as_posix(), sha) for path, sha in spec.prior_reports)),
        report_format=spec.report_format)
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
        save(spec.output, report)
    else:
        require(report == json.loads(spec.output.read_bytes()), 'Published validation report differs')
    return report['validationWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('clocks', 'write', 'verify'))
    parser.add_argument('--batch', choices=BATCHES, default='next')
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.archive_root, BATCHES[args.batch])))
