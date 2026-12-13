"""Reconcile the latest H3 development windows and select a bounded training batch."""
import argparse
from collections import defaultdict
from fractions import Fraction
import json
from pathlib import Path

from audit_h3_expansion import WINDOWS, index
from plan_h3_bracket_requests import covered_map_count, scheduled_requests
from plan_h3_receipt_recovery import (
    BIRMINGHAM_LOCATORS, BRACKET_LOCATORS, describe_batches, recovery_rows, recovery_state,
)
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import add_observations
from review_h3_dreamleague_6792 import REPORT as VALIDATION
from review_h3_ewc_6854 import REPORT as CALIBRATION
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7 import BLAST_6697, build_baseline
import review_h3_wallachia7_6723 as training
from review_h3_wallachia_three_series import REPORT as LATE, development_shortfalls


PINS = {
    'train': (training.OUTPUT, '2903ab4d93fa1d027711db47f178ae4f871291fa7747b198048ced8923a56b7d'),
    'validation': (VALIDATION, 'f1d4a0e038e23908c44c38031ec451c22ba93cb9501bfb088aa7c967261823e1'),
    'calibration': (CALIBRATION, '609c3f5b37270d8e168552350816023f6b93dbf5df812875aa9eb4de481222d0'),
    'development_test': (LATE, 'dd4e6a4d31e0c2691465dd32a35531abfae41ed4aed181c9c1da3e0520ae6f21'),
}
REPORT = Path('docs/evidence/s3-04-h3-development-checkpoint.json')


def training_observations(state, latest):
    sources = state['sources']
    builds, clocks, profiles = build_baseline(state, read_pinned(*BLAST_6697))
    for pin in (training.archive_6719.HEADERS, training.LAST, training.BASE):
        add_observations(read_pinned(*pin), builds, clocks)
    add_observations(latest, builds, clocks)
    archive = training.archive_6719
    metadata, heroes = training.read_archived_profile(
        sources, build=archive.BUILD, cache=archive.CACHE, hashes=archive.FILES,
        tracker_revision=archive.TRACKER, dotabuff_revision=archive.DOTABUFF)
    require(training.archive_profile(metadata) == latest['client'], 'Training client archive changed')
    return builds, clocks, {**profiles, archive.BUILD: heroes, training.BUILD: heroes}


def review(root):
    reports = {window: read_pinned(*pin) for window, pin in PINS.items()}
    state = recovery_state(Path('.tools'))
    require(all(report['sourcePinsSha256'] == state['sourcePinsSha256'] for report in reports.values()),
            'Development reports use different frozen data')
    latest = {
        'train': reports['train']['trainingWholeSeries']['after'],
        'validation': reports['validation']['validationWholeSeries']['after'],
        'calibration': reports['calibration']['calibrationWholeSeries']['after'],
        'development_test': reports['development_test']['windows']['development_test']['bracketAfter'],
    }

    groups = {window: defaultdict(set) for window in WINDOWS}
    for row in state['targets']:
        groups[row['window']][row['series']].add(row['id'])
    membership = state['membership']
    windows = {}
    seen_series, seen_maps = set(), set()
    for window, snapshot in latest.items():
        series = set(snapshot['series'])
        require(series <= groups[window].keys() and seen_series.isdisjoint(series), 'Series cross cohort boundaries')
        selected = {key: groups[window][key] for key in series}
        maps = set().union(*selected.values())
        require(seen_maps.isdisjoint(maps), 'Maps cross cohort boundaries')
        seen_series.update(series)
        seen_maps.update(maps)
        counted = covered_map_count(selected, membership, maps)
        require(counted == snapshot, 'Complete series differ from the frozen bracket for ' + window)
        windows[window] = dict(bracketAfter=counted)

    sources = state['sources']
    builds, clocks, profiles = training_observations(state, reports['train'])
    audit, rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    ready = {mid for mid, row in rows.items() if row['complete']}
    for window in ('train', 'development_test'):
        require(covered_map_count(groups[window], membership, ready) == latest[window],
                'Current evidence does not reproduce covered series for ' + window)
    late_excluded = [
        dict(series=key, membershipStatus=membership[key]['status'], observedMaps=sorted(ids),
             valveMaps=membership[key]['sourceMapIds'])
        for key, ids in sorted(groups['development_test'].items())
        if ids and ids <= ready and key not in latest['development_test']['series']
    ]
    strict = audit['strictEligibleMaps']
    require(all(report['strictEligibleMaps'] == strict for report in reports.values()),
            'Strict coverage requires a new audit')
    shortfalls = development_shortfalls(windows, sources['floors']['sampleFloors'])
    priority = max(WINDOWS, key=lambda window: shortfalls[window]['missingMaps'])
    require(priority == 'train', 'Reassess the priority window')

    events = rank_events(dict(maps=state['targets']), read_pinned(*EVENTS), sources, builds, clocks, ready,
                         membership, windows=(priority,), verified_client_profiles=profiles)
    scheduled_requests(events, builds, clocks)
    indexes = (BRACKET_LOCATORS, BIRMINGHAM_LOCATORS)
    locator_indexes = [read_pinned(*pin) for pin in indexes]
    recovery = recovery_rows(events, index(sources['history']['maps']), locator_indexes, root)
    batches = describe_batches(events, recovery)
    executable = [batch for batch in batches if batch['buildHypothesis'] and not batch['missingHeaderReceipts']]

    def batch_order(batch):
        maps = sum(len(groups[priority][series]) for series in batch['series'])
        requests = len(batch['headerIds']) + len(batch['plannedClockIds'])
        return Fraction(requests, maps), len(batch['plannedClockIds']), -maps, batch['leagueId']

    next_batch = min(executable, key=batch_order)
    next_batch['mapsIfVerified'] = sum(len(groups[priority][key]) for key in next_batch['series'])
    known_build_batches = [batch for event in events for batch in event['batches'] if batch['buildHypothesis']]
    planned, = [batch for batch in known_build_batches
                if [group['series'] for group in batch['batch']] == next_batch['series']]
    next_batch['targets'] = planned['batch']
    next_batch['replayReceipts'] = {row['matchId']: dict(status=row['status'], payloadSha256=row['payloadSha256'])
                                    for row in recovery if row['matchId'] in next_batch['headerIds']}
    offered = {group['series'] for batch in known_build_batches for group in batch['batch']}
    offered.update(series for batch in known_build_batches for series in batch['remainingSeries'])
    return dict(format='h3-development-checkpoint-v1', scope='exposed_development_only',
                sourcePinsSha256=state['sourcePinsSha256'], inputs={**state['inputs'], **dict(indexes),
                    **{path.as_posix(): sha for path, sha in PINS.values()}},
                windows=windows, shortfalls=shortfalls, lateMembershipExclusions=late_excluded,
                strictEligibleMaps=strict, priorityWindow=priority, nextBatch=next_batch,
                trainingQueueWithBuildHypothesis=dict(candidateSeries=len(offered),
                    mapsIfAllVerified=sum(len(groups[priority][key]) for key in offered)),
                replayAndStratzRequests=0, trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = review(args.archive_root)
    if args.mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published H3 checkpoint differs')
    print(json.dumps(dict(shortfalls=result['shortfalls'], nextBatch=result['nextBatch'])))
