"""Verify the frozen DreamLeague 1101572 batch before checking history clocks."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import covered_map_count
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6791_queue import LEAGUE, REPORT as QUEUE_REPORT, load_context
from review_h3_dreamleague_validation_batch import capture
from review_h3_dreamleague_validation_packet import plan_event
from review_h3_ewc_calibration_batch import load_receipts, required_clocks, review_development_batch
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save


PLAN = (QUEUE_REPORT, 'ad9da6db7370d99bacafc171a62b4b13547a055aa6cc39f2e6025e1f52cf926b')
CACHE = Path('.tools/h3-dreamleague-1101572')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-1101572.json')


def run(mode, root):
    frozen = read_pinned(*PLAN)
    queue, catalogue, sources, profiles, builds, clocks, baseline, coverage = load_context()
    _, rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    event = plan_event(rows, queue, catalogue, sources, builds, clocks, verified_client_profiles=profiles)
    require(event == frozen['nextPlan'] and baseline['validationWholeSeries']['after'] == frozen['validationWholeSeries'],
            'DreamLeague batch or baseline changed')
    batch, = event['batches']
    queue['events'] = [event]
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=root) for mid in batch['headerIds']}
    require(frozen['replayLocators'] == {mid: dict(url=url, sourceSha256=maps[mid]['receiptSha256'])
                                        for mid, url in locators.items()}, 'DreamLeague replay locators changed')
    if mode == 'capture':
        capture(maps, locators, CACHE)

    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks,
                             verified_client_profiles=profiles)
    if mode in ('capture', 'clocks'):
        return needed
    require(not needed and not list(CACHE.glob('stratz-*.json')), 'Review the STRATZ scope for the observed builds')
    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, coverage, receipts, versions={},
        inputs=(*frozen['inputs'].items(), (PLAN[0].as_posix(), PLAN[1])),
        report_format='h3-dreamleague-1101572-replay-review-v1', verified_client_profiles=profiles)
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'validation'}

    def totals(rows):
        return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})

    require(totals(before) == frozen['validationWholeSeries'], 'Whole-series baseline differs')
    report.update(validationWholeSeries=dict(before=totals(before), after=totals(after)),
                  receiptSha256=hashes, replayRequests=len(locators), stratzRequests=0,
                  requestPlan=event,
                  nextPlan=plan_event(after, queue, catalogue, sources, builds, clocks,
                                      verified_client_profiles=profiles))
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published DreamLeague batch differs')
    return report['validationWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.archive_root)))
