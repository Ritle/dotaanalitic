"""Verify the frozen six-replay training batch from the H3 development checkpoint."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_series_requests import EVENTS, rank_events
from plan_h3_receipt_recovery import recovery_state
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_birmingham_build import archived_replay_url
from review_h3_development_checkpoint import PINS, REPORT as CHECKPOINT, training_observations
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7 import BRACKETS
from review_h3_wallachia7_6719 import CACHE as CLIENT_CACHE, FILES as CLIENT_FILES


PLAN = (CHECKPOINT, '3d01ce4d0db3290563a739f2ebae3f196f06a2de866253389fc2d8813b8b2caa')
CACHE = Path('.tools/h3-wallachia7-6719-checkpoint-batch')
REPORT = Path('docs/evidence/s3-04-h3-wallachia7-training-batch.json')


def bounds_6721(sources, maps, builds, clocks, targets):
    commits = read_pinned(CLIENT_CACHE / 'tracker-commits.json', CLIENT_FILES['tracker-commits.json'])
    revision, = [row for row in commits if row['commit']['message'].startswith('6721 |')]
    archive_at = int(datetime.fromisoformat(revision['commit']['committer']['date']).timestamp()) * 10**6
    meta = index(sources['meta'])
    bounds = {}
    for mid in targets:
        contemporaries = [match for key, match in maps.items()
                          if meta[key]['leagueId'] == meta[mid]['leagueId'] and builds.get(key, '6721') == '6721']
        timely, possible = inspect_history(maps[mid], contemporaries, clocks)
        confirmed = [match for match in timely if builds.get(match['matchId']) == '6721']
        after_archive = [match for match in possible if int(match['startedAtUs']) >= archive_at]
        bounds[mid] = dict(confirmed=coverage(confirmed, maps[mid]),
                           afterArchiveSearch=coverage(after_archive, maps[mid]))
    return dict(steamTrackingRevision=revision['sha'], archiveCommitAt=revision['commit']['committer']['date'],
                archiveCommitDateUsedAsSearchHint=True, targets=bounds)


def run(mode, root):
    checkpoint = read_pinned(*PLAN)
    latest = read_pinned(*PINS['train'])
    state = recovery_state(Path('.tools'))
    require(checkpoint['sourcePinsSha256'] == state['sourcePinsSha256'] == latest['sourcePinsSha256'],
            'Training corpus changed')
    planned = checkpoint['nextBatch']
    targets = planned['targets']
    headers = planned['headerIds']
    require(planned['window'] == 'train' and len(headers) == len(set(headers)) == 6
            and set(headers) == set(planned['replayReceipts']) == {mid for group in targets for mid in group['targets']}
            and not planned['plannedClockIds'] and all(not group['historyToVerify'] for group in targets),
            'Frozen Wallachia request plan changed')
    league = planned['leagueId']
    maps = index(state['sources']['history']['maps'])
    locators = {mid: dict(url=archived_replay_url(maps[mid], int(league), archive_root=root),
                          sourceSha256=maps[mid]['receiptSha256']) for mid in headers}
    require(all(planned['replayReceipts'][mid] == dict(status='verified_local_receipt',
                                                      payloadSha256=ref['sourceSha256'])
                for mid, ref in locators.items()), 'Frozen Wallachia receipts changed')
    if mode == 'capture':
        capture(maps, {mid: ref['url'] for mid, ref in locators.items()}, CACHE)
        return headers

    receipts, hashes = {}, {}
    load_receipts(CACHE, headers, receipts, hashes)
    builds, clocks, profiles = training_observations(state, latest)
    batch = dict(buildHypothesis=planned['buildHypothesis'], batch=targets, headerIds=headers, clockIds=[])
    queue = dict(sourcePinsSha256=state['sourcePinsSha256'],
                 events=[dict(providerLeagueId=league, window='train', batches=[batch])])
    baseline = {window: value['after'] for window, value in latest['windows'].items()}
    valve = read_pinned(*BRACKETS)[league]
    report, before, after = review_batches(
        queue, receipts, state['sources'], builds, clocks, locators, [valve], baseline,
        {**checkpoint['inputs'], PLAN[0].as_posix(): PLAN[1]}, report_format='h3-wallachia7-training-batch-v1',
        check_score=True, versions={league: {}}, verified_client_profiles=profiles)
    for group in report['targetSeries']:
        require(group['valveMembership'] == state['membership'][group['seriesKey']]
                and group['valveMembership']['status'] == 'complete_map_list', 'Wallachia series changed')
    require(all(after[mid]['window'] == 'train' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside training')
    previous = training_whole_series(state, before)
    current = training_whole_series(state, after)
    require(previous == checkpoint['windows']['train']['bracketAfter'], 'Training series baseline changed')

    ready = {mid for mid, row in after.items() if row['complete']}
    events = rank_events(dict(maps=state['targets']), read_pinned(*EVENTS), state['sources'], builds, clocks, ready,
                         state['membership'], windows=('train',), verified_client_profiles=profiles)
    next_event, = [event for event in events if event['providerLeagueId'] == league]
    next_batch, = [batch for batch in next_event['batches'] if batch['buildHypothesis'] == '6719']
    next_locators = {mid: dict(url=archived_replay_url(maps[mid], int(league), archive_root=root),
                               sourceSha256=maps[mid]['receiptSha256']) for mid in next_batch['headerIds']}
    targets_6721 = sorted(mid for mid in headers if builds.get(mid) == '6721')
    report.update(trainingWholeSeries=dict(before=previous, after=current), receiptSha256=hashes,
                  requestPlan=planned, replayRequests=len(headers), stratzRequests=0, nextWallachiaPlan=next_event,
                  next6719ReplayLocators=next_locators,
                  historyBounds6721=bounds_6721(state['sources'], maps, builds, clocks, targets_6721))
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published Wallachia batch differs')
    return report['trainingWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.archive_root)))
