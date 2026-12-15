"""Recompute the H3 queue and prioritize series for the last six training maps."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from freeze_h3_birmingham_6725_training_revision import PROOF
from plan_h3_after_1065960 import audit_queue
from plan_h3_after_1072296 import REVISION as PREVIOUS_REVISION, recovery_scan, wallachia_cct_context
from plan_h3_after_1088795 import verify_boundaries
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_birmingham_6725_cross_event import QUEUE
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_8719282248 import ROOT


REVISION = (
    ROOT / 'docs/evidence/s3-04-h3-birmingham-6725-training-revision.json',
    '2d5991af1470be6726a5056e6303bd37208ce8aa5cb4f17b415a39fdbfecff66',
)
TRAINING_MAP_GOAL = 200


def prioritize_recovery(recovery, partly_covered, maps_needed):
    exact = {row['seriesId']: row for row in partly_covered}
    checks = []
    for row in recovery:
        coverage = exact[row['seriesId']]
        misses = {}
        for mid, facts in zip(coverage['targetIds'], coverage['allVerifiedLeagues'], strict=True):
            if not facts['covered']:
                missing = [key for key, count in facts['pairs'].items() if not count]
                missing += [key for key, count in zip(('radiantKillHistory', 'direKillHistory'),
                                                      facts['heroesWithKills'], strict=True) if not count]
                misses[mid] = missing
        require(set(misses) == set(row['missingTargets']), 'Recovery gaps differ from exact coverage')
        checks.append(dict(seriesId=row['seriesId'], leagueId=row['leagueId'], serverBuild=row['serverBuild'],
                           searchFrom=row['searchFrom'], cutoffAt=row['cutoffAt'], missingSignals=misses,
                           maximumAdditionalTrainingMaps=len(row['targetIds']), archivedCandidates=row['candidates']))
    # Prefer a usable archive lead, then fewer missing signals and a shorter external search window.
    checks.sort(key=lambda row: (
        not row['archivedCandidates'],
        sum(map(len, row['missingSignals'].values())),
        datetime.fromisoformat(row['cutoffAt']) - datetime.fromisoformat(row['searchFrom']),
        row['seriesId'],
    ))
    primary, reserve, capacity = [], [], 0
    for row in checks:
        if capacity >= maps_needed:
            reserve.append(row)
        else:
            primary.append(row)
            capacity += row['maximumAdditionalTrainingMaps']
    return dict(mapsNeeded=maps_needed, maximumPrimaryAdditionalMaps=capacity, primary=primary, reserve=reserve)


def build(archive_root):
    parent, _, context, rows, builds, clocks, profiles, intervals, previous_scoped = wallachia_cct_context()
    revision, previous_queue, proof = read_pinned(*REVISION), read_pinned(*QUEUE), read_pinned(*PROOF)
    state, sources = context['state'], context['sources']
    series = revision['series']
    require(revision['inputs'][PROOF[0].name] == PROOF[1] and revision['inputs'][QUEUE[0].name] == QUEUE[1]
            and revision['before'] == parent['after'] == previous_queue['trainingWholeSeries']
            and PREVIOUS_REVISION[1] == proof['trainingRevisionSha256'] == previous_queue['trainingRevisionSha256']
            and revision['sourcePinsSha256'] == previous_queue['sourcePinsSha256'] == state['sourcePinsSha256']
            and revision['strictEligibleMaps'] == 0, 'Training revision or frozen sources differ')
    candidates = proof['targetSeries']
    additions = {row['targetSeriesKey']: row['membership']['sourceMapIds'] for row in candidates.values()}
    require(len(additions) == 3 and series == {**parent['series'], **additions}
            and all(state['membership'][key]['status'] == 'complete_map_list'
                    and state['membership'][key]['sourceMapIds'] == members
                    for key, members in additions.items()), 'Birmingham training membership differs')
    require(set(previous_queue['excludedFromSharedHistory']) == previous_scoped, 'Previous source scopes differ')
    scoped_ids = previous_scoped | {mid for source in proof['verifiedSources'].values()
                                  for mid in source['series']['sourceMapIds']}
    require(all(verify_boundaries(sources['h2'], parent, series, target_series=key, source_ids=scoped_ids)
                == revision['independentBoundaries'] for key in additions), 'Frozen training boundaries differ')
    require(scoped_ids.isdisjoint(context['maps']) and scoped_ids.isdisjoint(builds)
            and scoped_ids.isdisjoint(clocks), 'Scoped history entered the shared archive')
    for members in additions.values():
        for mid in members:
            rows[mid] = {**rows[mid], 'complete': True}
    totals = training_whole_series(state, rows)
    require(set(totals['series']) == set(series)
            and {key: totals[key] for key in ('maps', 'wholeSeries')} == revision['after'],
            'Queue baseline differs from the frozen revision')
    queue = audit_queue(archive_root, context, rows, builds, clocks, profiles, intervals, totals['wholeSeries'])
    exact = queue['exact']
    require(exact['observedSeries'] == previous_queue['exact']['observedSeries'],
            'Training series denominator differs from the previous queue')
    recovery = recovery_scan(context, exact, builds, clocks, intervals, scoped_ids)
    priority = prioritize_recovery(recovery, exact['partlyCovered'], TRAINING_MAP_GOAL - revision['after']['maps'])
    return dict(format='h3-after-birmingham-6725-archive-plan-v1', scope='exposed_development_only', window='train',
                inputs={path.name: sha for path, sha in (REVISION, QUEUE, PROOF)},
                trainingRevisionSha256=REVISION[1], sourcePinsSha256=revision['sourcePinsSha256'],
                trainingWholeSeries=revision['after'], **queue, singleMapRecovery=recovery,
                recoveryPriority=priority, excludedFromSharedHistory=sorted(scoped_ids), providerRequests=0,
                strictEligibleMaps=0, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root), indent=2, allow_nan=False))
