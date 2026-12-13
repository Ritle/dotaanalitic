"""Verify another batch of complete DreamLeague 29 series on build 6790."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import covered_map_count, scheduled_requests
from plan_h3_receipt_recovery import describe_batches, recovery_state
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6791 import LATEST
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC, LEAGUE
from review_h3_ewc_calibration_batch import PLAN, load_receipts, review_development_batch
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6790'
SERIES = ('1098540', '1098542', '1098646')
RECOVERY = ('docs/evidence/s3-04-h3-receipt-recovery.json',
            'e06d44fe1a94b1f7442084aca62a2fb4881dab633dd95ce6183fd273a261c7f4')
CACHE = Path('.tools/h3-dreamleague-6790-next')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-6790-next.json')


def select_batch(state, saved):
    event, = [e for e in state['events'] if e['window'] == 'validation' and e['providerLeagueId'] == LEAGUE]
    batch, = [b for b in event['batches'] if b['buildHypothesis'] == BUILD]
    selected = dict(event, batches=[batch])
    registration, = [b for b in saved['batches'] if b['window'] == 'validation' and b['leagueId'] == LEAGUE
                     and b['buildHypothesis'] == BUILD]
    require(describe_batches([selected], saved['items']) == [registration]
            and tuple(json.loads(g['series'])[1] for g in batch['batch']) == SERIES
            and len(batch['headerIds']) == len(set(batch['headerIds'])) == 9
            and not batch['clockIds'] and all(not g['historyToVerify'] for g in batch['batch']),
            'DreamLeague batch differs from the frozen request')
    return selected, batch


def validate_reused_history(batch, report):
    plans = {g['series']: g['verifiedHistory'] for g in batch['batch']}
    for group in report['targetSeries']:
        for draft in group['drafts']:
            if draft['build'] != BUILD:
                continue
            witness = set(plans[group['seriesKey']][draft['matchId']])
            require(witness and witness <= set(draft['context']['historyIds']),
                    'Registered history lacks timely evidence')


def review(root):
    state = recovery_state(Path('.tools'))
    saved, full_queue = (read_pinned(*p) for p in (RECOVERY, PLAN))
    require(state['sourcePinsSha256'] == saved['sourcePinsSha256'] == full_queue['sourcePinsSha256'],
            'H3 corpus changed')
    event, batch = select_batch(state, saved)
    queue = dict(full_queue, events=[event])
    sources = state['sources']
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=root) for mid in batch['headerIds']}
    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    require(not list(CACHE.glob('stratz-*.json')), 'Unexpected STRATZ receipt')
    builds, clocks = state['builds'], state['clocks']
    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, state['baseline'], receipts,
        versions={BUILD: 187}, inputs=(EWC, BUILD_6788, LATEST, RECOVERY, EVENTS),
        report_format='h3-dreamleague-6790-next-v1')
    validate_reused_history(batch, report)
    require(all(after[mid]['window'] == 'validation' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside validation')
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'validation'}

    def totals(rows):
        return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})

    baseline = totals(before)
    require(baseline == read_pinned(*LATEST)['validationWholeSeries']['after'], 'Validation count changed')
    report['validationWholeSeries'] = dict(before=baseline, after=totals(after))
    report['windows'] = {'validation': report['windows']['validation']}
    report['partialSeries'] = [row for row in report['partialSeries'] if row['series'] in groups]
    report.update(receiptSha256=hashes, replayRequests=len(locators), stratzRequests=0)

    targets = [row for row in after.values() if row['window'] == 'validation' and row['series'] in groups]
    ready = {row['id'] for row in targets if row['complete']}
    next_event, = [e for e in rank_events(dict(maps=targets), read_pinned(*EVENTS), sources, builds, clocks,
                                          ready, queue['series'], windows=('validation',))
                   if e['providerLeagueId'] == LEAGUE]
    scheduled_requests([next_event], builds, clocks)
    report['nextBatches'] = next_event['batches']
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    report = review(args.archive_root)
    if args.mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published validation report differs')
    print(json.dumps(report['validationWholeSeries']))
