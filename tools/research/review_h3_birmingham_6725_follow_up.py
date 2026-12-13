"""Verify the next three Birmingham training series against the pinned queue."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import describe_batches, recovery_rows
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import REPORT as BIRMINGHAM_PATH, training_whole_series
from review_h3_birmingham_6725_batch import BUILD, LEAGUE
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts, required_clocks
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7_6724 import EIGHTH, REPORT as QUEUE_PATH, training_context


QUEUE = (QUEUE_PATH, 'bae8a829df9f421f8fdbbd99f967931b2edee92125000ee1ab9dad49b8bbe29c')
BIRMINGHAM = (BIRMINGHAM_PATH, '0c8790f6aaf3b8d18201cff0be0a8e69c8acc152bf517bae4f22ac6a455945ab')
CACHE = Path('.tools/h3-birmingham-6725-follow-up')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-6725-follow-up.json')
SERIES = ('1078096', '1078098', '1078247')
DONOR = '8739952615'


def review(mode, root):
    state, builds, clocks, profiles, _ = training_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    frozen, prior, last = (read_pinned(*pin) for pin in (QUEUE, BIRMINGHAM, EIGHTH))
    require(state['sourcePinsSha256'] == frozen['sourcePinsSha256'] == prior['sourcePinsSha256'],
            'Training corpus changed')
    planned, = [b for b in frozen['trainingBatches'] if b['leagueId'] == LEAGUE and b['buildHypothesis'] == BUILD]
    header_ids = planned['headerIds']
    require(planned['window'] == 'train' and tuple(json.loads(key)[1] for key in planned['series']) == SERIES
            and len(header_ids) == len(set(header_ids)) == 5 and not planned['missingHeaderReceipts']
            and planned['plannedClockIds'] == [DONOR], 'Birmingham request budget changed')
    groups = [prior['nextBirmingham']['seriesPlans'][key] for key in planned['series']]
    require({mid for group in groups for mid in group['newHeaderIds']} == set(header_ids)
            and {mid for group in groups for mid in group['historyToVerify'].values()} == {DONOR}
            and all(group['targets'] == state['membership'][group['series']]['sourceMapIds']
                    and state['membership'][group['series']]['status'] == 'complete_map_list'
                    for group in groups), 'Birmingham target membership or request plan changed')
    batch = dict(buildHypothesis=BUILD, batch=groups, headerIds=header_ids, clockIds=[DONOR])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=root) for mid in header_ids}
    if mode == 'capture':
        capture(maps, locators, CACHE)
    receipts, hashes = {}, {}
    load_receipts(CACHE, header_ids, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks,
                             verified_client_profiles=profiles)
    if mode in ('capture', 'clocks'):
        return needed
    require({path.stem for path in CACHE.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)

    baseline = {window: value['after'] for window, value in last['windows'].items()}
    origins = {mid: dict(url=url, sourceSha256=maps[mid]['receiptSha256']) for mid, url in locators.items()}
    event = dict(providerLeagueId=LEAGUE, window='train', batches=[batch])
    inputs = {**frozen['inputs'], **{path.as_posix(): sha for path, sha in (QUEUE, BIRMINGHAM)}}
    report, before, after = review_batches(
        dict(events=[event], sourcePinsSha256=state['sourcePinsSha256']), receipts, sources, builds, clocks,
        origins, [read_pinned(*BRACKETS)[LEAGUE]], baseline, inputs,
        report_format='h3-birmingham-6725-follow-up-v1', check_score=True, versions={LEAGUE: {BUILD: 183}},
        verified_client_profiles=profiles)
    for group in report['targetSeries']:
        require(group['valveMembership'] == state['membership'][group['seriesKey']], 'Birmingham series changed')
    initial = training_whole_series(state, before)
    require(initial == frozen['trainingWholeSeries']['after'], 'Training coverage baseline changed')
    require(all(after[mid]['window'] == 'train' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside training')

    ready = {mid for mid, row in after.items() if row['complete']}
    events = rank_events(dict(maps=state['targets']), read_pinned(*EVENTS), sources, builds, clocks, ready,
                         state['membership'], windows=('train',), verified_client_profiles=profiles)
    recovery = recovery_rows(events, maps, [], root)
    report.update(trainingWholeSeries=dict(before=initial, after=training_whole_series(state, after)),
                  requestPlan=planned, replayRequests=len(header_ids), stratzRequests=len(needed), receiptSha256=hashes,
                  trainingBatches=describe_batches(events, recovery),
                  nextBirminghamPlan=next(e for e in events if e['providerLeagueId'] == LEAGUE))
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published Birmingham report differs')
    return dict(trainingWholeSeries=report['trainingWholeSeries'], newlyCoveredMaps=report['newlyCoveredMaps'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(review(args.mode, args.archive_root)))
