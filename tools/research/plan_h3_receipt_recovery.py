"""List frozen OpenDota receipts needed by the next H3 series batches."""
import argparse
from collections import defaultdict
import json
from pathlib import Path

from audit_h3_expansion import PINS, WINDOWS, digest, index, load_sources
from plan_h3_bracket_requests import LOCATORS as BRACKET_LOCATORS, covered_map_count, scheduled_requests
from plan_h3_series_requests import EVENTS, attach_locators, rank_events
from review_h3_birmingham_6726 import LOCATORS as BIRMINGHAM_LOCATORS
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6791 import BUILD_6788, EWC, LATEST
from review_h3_ewc_calibration_batch import PLAN, audit_rows, prior_evidence
from review_h3_late_pilot_builds import read_pinned, require, save


REPORT = Path('docs/evidence/s3-04-h3-receipt-recovery.json')
BRACKET_PLAN = 'docs/evidence/s3-04-h3-bracket-request-plan.json'


def receipt_uses(events):
    uses = defaultdict(list)
    for event in events:
        for batch in event['batches']:
            header_ids = set(batch['headerIds'])
            linked = set()
            for group in batch['batch']:
                history = defaultdict(list)
                for target, donor in group['historyToVerify'].items():
                    history[donor].append(target)
                targets = set(group['pending'])
                for mid in sorted(header_ids.intersection(targets | history.keys())):
                    linked.add(mid)
                    uses[mid].append(dict(window=event['window'], leagueId=event['providerLeagueId'],
                                          seriesKey=group['series'], buildHypothesis=batch['buildHypothesis'],
                                          target=mid in targets, historyFor=sorted(history[mid])))
            require(linked == header_ids, 'Replay header has no series dependency')
    return uses


def recovery_rows(events, maps, locator_indexes, archive_root):
    rows = []
    for mid, uses in receipt_uses(events).items():
        leagues = {use['leagueId'] for use in uses}
        require(len(leagues) == 1, 'Replay header requested under different leagues')
        league, = leagues
        match = maps[mid]
        try:
            archived_replay_url(match, int(league), archive_root=archive_root)
            status = 'verified_local_receipt'
        except ValueError as error:
            if str(error) != 'Missing pinned map receipt: ' + mid:
                raise
            status = 'missing_receipt'
        if status == 'missing_receipt':
            for locators in locator_indexes:
                if mid in locators:
                    check = dict(headerIds=[mid])
                    attach_locators([dict(batches=[check])], locators, maps)
                    if not check['missingLocalReplayLocators']:
                        status = 'verified_locator_index'
                        break
        rows.append(dict(matchId=mid, payloadSha256=match['receiptSha256'], sourceSeriesId=match['seriesId'],
                         status=status, uses=uses, seriesCount=len({use['seriesKey'] for use in uses})))
    return sorted(rows, key=lambda row: (not any(use['buildHypothesis'] for use in row['uses']),
                                         -row['seriesCount'], row['matchId']))


def describe_batches(events, recovery):
    unavailable = {row['matchId'] for row in recovery if row['status'] == 'missing_receipt'}
    return [dict(window=event['window'], leagueId=event['providerLeagueId'], event=event['name'],
                 buildHypothesis=batch['buildHypothesis'], series=[group['series'] for group in batch['batch']],
                 headerIds=batch['headerIds'], plannedClockIds=batch['clockIds'],
                 missingHeaderReceipts=sorted(unavailable.intersection(batch['headerIds'])))
            for event in events for batch in event['batches']]


def recovery_state(archive_root):
    sources = load_sources(archive_root)
    joint = read_pinned(*PLAN)
    bracket = (BRACKET_PLAN, joint['inputs'][BRACKET_PLAN])
    previous = read_pinned(*bracket)
    catalogue = read_pinned(*EVENTS)
    pins_sha = digest(PINS.read_bytes())
    require(pins_sha == joint['sourcePinsSha256'] == previous['sourcePinsSha256'], 'H3 corpus changed')
    builds, clocks, baseline = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    audit, rows = audit_rows(sources, builds, clocks)
    require({window: value['complete'] for window, value in audit['windows'].items()} == baseline,
            'Development coverage changed')

    membership = {**previous['membership'], **joint['series']}
    targets = [row for row in rows.values() if row['window'] in ('train', 'development_test')
               or joint['series'].get(row['series'], {}).get('window') == row['window']]
    ready = {mid for mid, row in rows.items() if row['complete']}
    events = rank_events(dict(maps=targets), catalogue, sources, builds, clocks, ready, membership, windows=WINDOWS)
    for event in events:
        scheduled_requests([event], builds, clocks)
    return dict(sources=sources, events=events, targets=targets, membership=membership, ready=ready,
                builds=builds, clocks=clocks, baseline=baseline, sourcePinsSha256=pins_sha,
                inputs=dict((PLAN, bracket, EVENTS, EWC, BUILD_6788, LATEST)))


def plan(archive_root):
    state = recovery_state(archive_root)
    events = state['events']
    indexes = (BRACKET_LOCATORS, BIRMINGHAM_LOCATORS)
    locators = [read_pinned(archive_root.joinpath(*Path(path).parts[1:]), sha) for path, sha in indexes]
    recovery = recovery_rows(events, index(state['sources']['history']['maps']), locators, archive_root)

    groups = {window: defaultdict(set) for window in WINDOWS}
    for row in state['targets']:
        groups[row['window']][row['series']].add(row['id'])
    windows = {}
    for window in WINDOWS:
        window_rows = [row for row in recovery if any(use['window'] == window for use in row['uses'])]
        missing = [row for row in window_rows if row['status'] == 'missing_receipt']
        windows[window] = dict(covered=covered_map_count(groups[window], state['membership'], state['ready']),
                               requiredHeaders=len(window_rows), missingReceipts=len(missing),
                               missingWithBuildHypothesis=sum(any(use['window'] == window and use['buildHypothesis']
                                                                  for use in row['uses']) for row in missing))
    return dict(format='h3-receipt-recovery-plan-v1', scope='exposed_development_only',
                sourcePinsSha256=state['sourcePinsSha256'], inputs={**state['inputs'], **dict(indexes)}, windows=windows,
                planningScope='first_batch_per_event_and_build_hypothesis',
                batches=describe_batches(events, recovery), items=recovery,
                trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = plan(args.archive_root)
    if args.mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published receipt inventory differs')
    print(json.dumps(result['windows']))
