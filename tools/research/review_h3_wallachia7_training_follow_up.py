"""Verify the second Wallachia 7 training batch against its frozen request plan."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_receipt_recovery import recovery_state
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_build import archived_replay_url
from review_h3_development_checkpoint import PINS, training_observations
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts, required_clocks
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7 import BRACKETS
from review_h3_wallachia7_training_batch import REPORT as PREVIOUS


PLAN = (PREVIOUS, '7ce580ebf5bb5799e82990cb973ff7ae7565ba4f464cf2f60a0dd666c9fa69a0')
BUILD = '6719'
CACHE = Path('.tools/h3-wallachia7-6719-follow-up')
REPORT = Path('docs/evidence/s3-04-h3-wallachia7-training-follow-up.json')


def run(mode, root):
    previous = read_pinned(*PLAN)
    latest = read_pinned(*PINS['train'])
    state = recovery_state(Path('.tools'))
    require(previous['sourcePinsSha256'] == state['sourcePinsSha256'] == latest['sourcePinsSha256'],
            'Training corpus changed')
    planned = previous['nextWallachiaPlan']
    batch, = [row for row in planned['batches'] if row['buildHypothesis'] == BUILD]
    headers = batch['headerIds']
    league = planned['providerLeagueId']
    maps = index(state['sources']['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(league), archive_root=root) for mid in headers}
    origins = {mid: dict(url=url, sourceSha256=maps[mid]['receiptSha256']) for mid, url in locators.items()}
    require(origins == previous['next6719ReplayLocators'], 'Frozen Wallachia replay locators changed')
    if mode == 'capture':
        capture(maps, locators, CACHE)

    receipts, hashes = {}, {}
    load_receipts(CACHE, headers, receipts, hashes)
    builds, clocks, profiles = training_observations(state, latest)
    add_observations(previous, builds, clocks)
    needed = required_clocks(batch, state['sources'], maps, locators, receipts, builds, clocks,
                             verified_client_profiles=profiles)
    if mode in ('capture', 'clocks'):
        return needed
    require({path.stem for path in CACHE.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)

    queue = dict(sourcePinsSha256=state['sourcePinsSha256'], events=[dict(planned, batches=[batch])])
    baseline = {window: value['after'] for window, value in previous['windows'].items()}
    valve = read_pinned(*BRACKETS)[league]
    report, before, after = review_batches(
        queue, receipts, state['sources'], builds, clocks, origins, [valve], baseline,
        {**previous['inputs'], PLAN[0].as_posix(): PLAN[1]}, report_format='h3-wallachia7-training-follow-up-v1',
        check_score=True, versions={league: {BUILD: 183}}, verified_client_profiles=profiles)
    for group in report['targetSeries']:
        require(group['valveMembership'] == state['membership'][group['seriesKey']]
                and group['valveMembership']['status'] == 'complete_map_list', 'Wallachia series changed')
    require(all(after[mid]['window'] == 'train' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside training')
    initial = training_whole_series(state, before)
    require(initial == previous['trainingWholeSeries']['after'], 'Training series baseline changed')

    ready = {mid for mid, row in after.items() if row['complete']}
    events = rank_events(dict(maps=state['targets']), read_pinned(*EVENTS), state['sources'], builds, clocks, ready,
                         state['membership'], windows=('train',), verified_client_profiles=profiles)
    next_event, = [event for event in events if event['providerLeagueId'] == league]
    next_batch, = [row for row in next_event['batches'] if row['buildHypothesis'] == BUILD]
    next_locators = {mid: dict(url=archived_replay_url(maps[mid], int(league), archive_root=root),
                               sourceSha256=maps[mid]['receiptSha256']) for mid in next_batch['headerIds']}
    report.update(trainingWholeSeries=dict(before=initial, after=training_whole_series(state, after)),
                  receiptSha256=hashes, requestPlan=batch, replayRequests=len(headers), stratzRequests=len(needed),
                  nextWallachiaPlan=next_event, next6719ReplayLocators=next_locators)
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published Wallachia follow-up differs')
    return report['trainingWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.archive_root)))
