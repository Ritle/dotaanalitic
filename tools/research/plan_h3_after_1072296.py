"""Recompute the H3 queue and screen one-map history additions from the frozen archive."""
import argparse
from collections import defaultdict
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from collect_h3_replay_batch import verified_donor
from freeze_h3_1072296_training_revision import PROOF, SERIES_KEY, TARGETS
from plan_h3_after_1065960 import audit_queue
from plan_h3_after_1072323 import REVISION as PREVIOUS_REVISION, wallachia7_context
from plan_h3_after_1088795 import verify_boundaries
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_dreamleague_6791 import historical_pool
from review_h3_dreamleague25_profiles import archive_time
from review_h3_dreamleague28_6715 import PROFILE_6715
from review_h3_ewc_clocks import coverage
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_8719282248 import ROOT, utc
from review_h3_wbt_8719768511 import QUEUE


REVISION = (
    ROOT / 'docs/evidence/s3-04-h3-wallachia7-1072296-training-revision.json',
    '90ee734f4fce39892bebfdaf73642b932e0a78d9f116fa371c580827bbf0016d',
)
PROFILE = (ROOT / PROFILE_6715[0], PROFILE_6715[1])


def screen_history(first, gaps, pool, builds, clocks, membership, build, window_start):
    in_window = [row for row in pool if int(row['startedAtUs']) >= window_start or builds.get(row['matchId']) == build]
    timely, possible = inspect_history(first, in_window, clocks)
    possible_ids = {row['matchId'] for row in possible}
    timely_ids = {row['matchId'] for row in timely}
    # Check every completed map for pair coverage, including sources with explicitly late clocks.
    _, completed = inspect_history(first, in_window, {})
    blocked = defaultdict(list)
    candidates = []
    for row in completed:
        mid = row['matchId']
        if any(mid in known or not coverage([*history, row], target)['covered'] for target, history, known in gaps):
            continue
        if builds.get(mid, build) != build:
            blocked['differentBuild'].append(mid)
            continue
        if mid not in possible_ids:
            blocked['lateProcessing'].append(mid)
            continue
        missing = []
        if mid not in builds:
            missing.append('serverBuild')
        if mid not in timely_ids:
            missing.append('processingTimes')
        if not verified_donor(membership, row, None):
            missing.append('wholeSeries')
        candidates.append(dict(matchId=mid, sourceSeriesId=row['seriesId'],
                               completedAt=utc(int(row['completedAtUs']) // 10**6), missingEvidence=missing))
    candidates.sort(key=lambda row: (len(row['missingEvidence']), row['completedAt'], row['matchId']))
    return candidates, {key: sorted(ids) for key, ids in sorted(blocked.items())}


def recovery_scan(context, exact, builds, clocks, intervals, scoped_ids):
    maps = context['maps']
    membership = context['state']['membership']
    meta = index(context['sources']['meta'])
    pool = [row for row in historical_pool(maps, {}, build=None) if row['matchId'] not in scoped_ids]
    profile = read_pinned(*PROFILE)['client']
    require(profile['build'] == '6715', 'DreamLeague profile differs')
    intervals = {**intervals, '6715': (
        archive_time(max(profile['steamTrackingCommitAt'], profile['dotabuffCommitAt'])), 2**63 - 1
    )}
    result = []
    for series in exact['partlyCovered']:
        first = maps[series['targetIds'][0]]
        build = series['build']
        window_start, _ = intervals[build]
        cutoff = int(series['cutoffAtUs'])
        require(int(first['startedAtUs']) == cutoff and window_start < cutoff, 'Different recovery window')
        gaps = []
        for mid, prior in zip(series['targetIds'], series['allVerifiedLeagues'], strict=True):
            if not prior['covered']:
                history_ids = set(prior['historyIds'])
                history = [maps[hid] for hid in prior['historyIds']]
                require(coverage(history, maps[mid]) == prior, 'Archive coverage differs')
                gaps.append((maps[mid], history, history_ids))
        require(gaps, 'Partly covered series has no history gap')
        candidates, blocked = screen_history(first, gaps, pool, builds, clocks, membership, build, window_start)
        result.append(dict(seriesId=series['seriesId'], targetIds=series['targetIds'],
                           missingTargets=[target['matchId'] for target, _, _ in gaps],
                           leagueId=meta[first['matchId']]['leagueId'], serverBuild=build,
                           searchFrom=utc(window_start // 10**6), cutoffAt=utc(cutoff // 10**6),
                           candidates=candidates, blocked=blocked))
    return result


def next_history_check(recovery):
    options = [(row, candidate) for row in recovery for candidate in row['candidates']]
    if options:
        row, candidate = min(options, key=lambda item: (len(item[1]['missingEvidence']), -len(item[0]['targetIds']),
                                                        item[0]['cutoffAt'], item[1]['matchId']))
        return dict(kind='verify_archived_source', seriesId=row['seriesId'], serverBuild=row['serverBuild'],
                    cutoffAt=row['cutoffAt'], candidate=candidate)
    groups = defaultdict(list)
    for row in recovery:
        groups[row['serverBuild'], row['leagueId']].append(row)
    if not groups:
        return None
    rows = min(groups.values(), key=lambda group: (-sum(len(r['targetIds']) for r in group),
                                                    min(r['cutoffAt'] for r in group)))
    return dict(kind='scan_other_leagues', serverBuild=rows[0]['serverBuild'], targetLeagueId=rows[0]['leagueId'],
                searchFrom=min(row['searchFrom'] for row in rows), untilExclusive=max(row['cutoffAt'] for row in rows),
                targets=[dict(seriesId=row['seriesId'], missingTargets=row['missingTargets'], cutoffAt=row['cutoffAt'])
                         for row in rows], maximumAdditionalTrainingMaps=sum(len(row['targetIds']) for row in rows))


def wallachia_cct_context():
    parent, _, context, rows, builds, clocks, profiles, intervals = wallachia7_context()
    revision, previous_queue, proof = read_pinned(*REVISION), read_pinned(*QUEUE), read_pinned(*PROOF)
    state, sources = context['state'], context['sources']
    series = revision['series']
    require(revision['inputs'][PROOF[0].name] == PROOF[1] and revision['inputs'][QUEUE[0].name] == QUEUE[1]
            and revision['before'] == parent['after'] == previous_queue['trainingWholeSeries']
            and PREVIOUS_REVISION[1] == proof['trainingRevisionSha256'] == previous_queue['trainingRevisionSha256']
            and revision['sourcePinsSha256'] == previous_queue['sourcePinsSha256'] == state['sourcePinsSha256']
            and revision['strictEligibleMaps'] == 0, 'Training revision or frozen sources differ')
    require(series == {**parent['series'], SERIES_KEY: list(TARGETS)}
            and state['membership'][SERIES_KEY]['status'] == 'complete_map_list'
            and state['membership'][SERIES_KEY]['sourceMapIds'] == series[SERIES_KEY],
            'Wallachia training membership differs')
    scoped_ids = set(previous_queue['excludedFromSharedHistory'])
    scoped_ids.update(mid for source in proof['sources'].values() for mid in source['series']['sourceMapIds'])
    require(verify_boundaries(sources['h2'], parent, series, target_series=SERIES_KEY, source_ids=scoped_ids)
            == revision['independentBoundaries'], 'Training boundaries differ from the frozen revision')
    require(scoped_ids.isdisjoint(context['maps']) and scoped_ids.isdisjoint(builds)
            and scoped_ids.isdisjoint(clocks), 'Scoped history entered the shared archive')
    rows = {**rows, **{mid: {**rows[mid], 'complete': True} for mid in TARGETS}}
    totals = training_whole_series(state, rows)
    require(set(totals['series']) == set(series)
            and {key: totals[key] for key in ('maps', 'wholeSeries')} == revision['after'],
            'Queue baseline differs from the frozen revision')
    return revision, previous_queue, context, rows, builds, clocks, profiles, intervals, scoped_ids


def build(archive_root):
    revision, previous_queue, context, rows, builds, clocks, profiles, intervals, scoped_ids = wallachia_cct_context()
    queue = audit_queue(archive_root, context, rows, builds, clocks, profiles, intervals, revision['after']['wholeSeries'])
    require(queue['exact']['observedSeries'] == previous_queue['exact']['observedSeries'],
            'Training series denominator differs from the previous queue')
    recovery = recovery_scan(context, queue['exact'], builds, clocks, intervals, scoped_ids)
    return dict(format='h3-after-1072296-archive-plan-v1', scope='exposed_development_only', window='train',
                inputs={path.name: sha for path, sha in (REVISION, QUEUE, PROOF, PROFILE)},
                trainingRevisionSha256=REVISION[1], sourcePinsSha256=revision['sourcePinsSha256'],
                trainingWholeSeries=revision['after'], **queue, singleMapRecovery=recovery,
                nextHistoryCheck=next_history_check(recovery), excludedFromSharedHistory=sorted(scoped_ids),
                providerRequests=0, strictEligibleMaps=0, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root), indent=2, allow_nan=False))
