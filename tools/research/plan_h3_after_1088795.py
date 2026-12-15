"""Freeze Wallachia 1088795 in H3 development training and recompute its queue."""
import argparse
from datetime import datetime
import json
from math import isfinite
from pathlib import Path

from audit_h3_expansion import digest, index, inspect_history
from freeze_h3_1065960_training_revision import BASE_FEATURES, canonical
from plan_h3_after_1065960 import REVISION, audit_queue, load_revision_context
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague_1065960_cross_event import ROOT
from review_h3_ewc_clocks import coverage, processed_before
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia_1088795 import BUILD, DONOR, DONOR_SERIES, DONOR_SERIES_MAPS, SERIES, TARGETS


PROOF = (
    ROOT / 'docs/evidence/s3-04-h3-wallachia8-1088795-source-review.json',
    '898701928438b9b2617c82f8bf34926be2e1916fff37a3f6ade2c0b55268e22e',
)
SERIES_KEY = json.dumps(['opendota', SERIES], separators=(',', ':'))
DONOR_KEY = json.dumps(['opendota', DONOR_SERIES], separators=(',', ':'))


def verify_boundaries(dataset, parent, series, *, target_series=SERIES_KEY, source_ids=(DONOR,)):
    rows = index(dataset['rows'])
    require(dataset['syntheticOnly'] is False and dataset['independentTest'] is False,
            'Expected the frozen development dataset')
    maps = [mid for members in series.values() for mid in members]
    source_only = {*parent['featureSourceOnly'], *parent['excludedLateSource'], *source_ids}
    require(len(maps) == len(set(maps)) and set(maps).isdisjoint(source_only),
            'Training maps overlap or include a history-only source')
    for key, members in series.items():
        require(all(rows[mid]['nominalWindow'] == 'train' and rows[mid]['pairedEligible'] is True
                    and rows[mid]['seriesKey'] == key for mid in members), 'Training membership differs from H2')
    require({mid for mid, row in rows.items() if row['seriesKey'] == target_series} == set(series[target_series]),
            'Wallachia targets must contain the entire known series')
    protected = {mid: [row['nominalWindow'], row['seriesKey']] for mid, row in rows.items()
                 if row['nominalWindow'] in ('validation', 'calibration', 'development_test')}
    parent_guard = parent['independentBoundaries']
    require(digest(canonical(protected)) == parent_guard['protectedDevelopmentMembershipSha256']
            and len(protected) == parent_guard['protectedDevelopmentMapCount']
            and set(maps).isdisjoint(protected) and set(series).isdisjoint(key for _, key in protected.values()),
            'Development folds overlap or differ from the parent')
    last_target = max(datetime.fromisoformat(rows[mid]['startedAt']) for mid in maps)
    require(all(last_target < datetime.fromisoformat(window['fromInclusive'])
                for window in parent_guard['checkedIndependentWindows'].values()),
            'Training crosses an independent assessment window')
    return {**parent_guard, 'lastTrainingTargetAt': last_target.isoformat()}


def accepted_sources(proof, builds, clocks, cutoff):
    source = proof['source']
    membership = source['membership']
    require(source['matchId'] == DONOR and source['use'] == 'history_features' and source['build'] == BUILD
            and membership['valveSeriesId'] == DONOR_SERIES and membership['status'] == 'complete_map_list'
            and set(membership['sourceMapIds']) == DONOR_SERIES_MAPS, 'History source membership differs')
    clock = {key: int(datetime.fromisoformat(source[field]).timestamp()) for key, field in (
        ('parsedDateTime', 'parsedAt'), ('statsDateTime', 'statsAt'))}
    require(processed_before(clock, cutoff), 'History source was processed at or after the cutoff')
    add_observations({'headers': {DONOR: {'serverBuild': BUILD}}, 'historicalClocks': {DONOR: clock}}, builds, clocks)
    return membership


def wallachia8_context():
    context, parent, rows, builds, clocks, profiles, intervals = load_revision_context()
    proof = read_pinned(*PROOF)
    state, maps = context['state'], context['maps']
    require(proof['trainingWholeSeries'] == parent['after'] == {'maps': 180, 'wholeSeries': 86}
            and proof['sourcePinsSha256'] == parent['sourcePinsSha256'] == state['sourcePinsSha256']
            and proof['strictEligibleMaps'] == 0 and proof['eligibleForTrainingRevision'] is True
            and proof['targetSeriesId'] == SERIES and SERIES_KEY not in parent['series']
            and proof['targetMembership'] == state['membership'][SERIES_KEY]
            and proof['targetMembership']['status'] == 'complete_map_list'
            and {row['matchId'] for row in proof['targets']} == set(TARGETS)
            and set(proof['targetMembership']['sourceMapIds']) == set(TARGETS), 'Wallachia proof differs')
    series = {**parent['series'], SERIES_KEY: proof['targetMembership']['sourceMapIds']}
    dataset = context['sources']['h2']
    boundaries = verify_boundaries(dataset, parent, series)
    h2 = index(dataset['rows'])
    cutoff = int(maps[TARGETS[0]]['startedAtUs'])
    require(cutoff == min(int(maps[mid]['startedAtUs']) for mid in TARGETS)
            == int(datetime.fromisoformat(proof['firstMapCutoffAt']).timestamp()) * 10**6, 'Series cutoff differs')
    donor_membership = accepted_sources(proof, builds, clocks, cutoff)
    require(state['membership'].get(DONOR_KEY, donor_membership) == donor_membership,
            'Donor conflicts with the frozen series archive')
    state = {**state, 'membership': {**state['membership'], DONOR_KEY: donor_membership}}
    context = {**context, 'state': state}
    additions = []
    for target in proof['targets']:
        mid, history = target['matchId'], target['after']
        prior_ids = history['historyIds']
        require(rows[mid]['tags'] and builds.get(mid) == BUILD and history['covered'] is True
                and len(prior_ids) == len(set(prior_ids)) and DONOR in prior_ids
                and set(prior_ids).isdisjoint(TARGETS) and all(builds.get(m) == BUILD for m in prior_ids),
                'Series inputs lack verified build, draft or history')
        eligible, _ = inspect_history(maps[TARGETS[0]], [maps[m] for m in prior_ids], clocks)
        require(coverage(eligible, maps[mid]) == history, 'Frozen coverage no longer reproduces')
        features, side = h2[mid]['inputs'], h2[mid]['teamASide']
        require(side in ('radiant', 'dire') and set(features) == set(BASE_FEATURES)
                and all(isfinite(x) for x in features.values()), 'H2 inputs differ')
        direction = 1 if side == 'radiant' else -1
        speed, attack_range = target['profileRadiantMinusDire']
        additions.append(dict(matchId=mid, seriesKey=SERIES_KEY, startedAt=h2[mid]['startedAt'],
                              featureHistoryCutoffAt=proof['firstMapCutoffAt'], serverBuild=BUILD, teamASide=side,
                              h2Inputs=features, historyCoverage=history,
                              profileInputs={'moveSpeedDeltaPer10': direction * speed / 10,
                                             'attackRangeDeltaPer100': direction * attack_range / 100}))
    admitted = {**rows, **{mid: {**rows[mid], 'complete': True} for mid in TARGETS}}
    after = training_whole_series(state, admitted)
    totals = {key: after[key] for key in ('maps', 'wholeSeries')}
    require(set(after['series']) == set(series) and totals == {'maps': 183, 'wholeSeries': 87},
            'Revision must add exactly three maps in one whole series')
    pins = {path.name: sha for path, sha in (REVISION, PROOF)}
    manifest = dict(format='h3-development-training-membership-v1', scope='previously_exposed_train_only',
                    sourcePinsSha256=parent['sourcePinsSha256'], inputs=pins, before=parent['after'], after=totals,
                    series=dict(sorted(series.items())), additions=additions,
                    featureSourceOnly=[*parent['featureSourceOnly'], DONOR], excludedLateSource=parent['excludedLateSource'],
                    independentBoundaries=boundaries, strictEligibleMaps=0, providerRequests=0,
                    trainingPerformed=False, independentTestPerformed=False, deployable=False)
    return manifest, context, admitted, builds, clocks, profiles, intervals


def build(archive_root):
    manifest, context, admitted, builds, clocks, profiles, intervals = wallachia8_context()
    totals = manifest['after']
    queue = audit_queue(archive_root, context, admitted, builds, clocks, profiles, intervals, totals['wholeSeries'])
    manifest_sha = digest((json.dumps(manifest, indent=2, allow_nan=False) + '\n').encode())
    return {'revision': manifest, 'queue': dict(format='h3-after-1088795-archive-plan-v1',
            scope='exposed_development_only', window='train', inputs=manifest['inputs'], trainingRevisionSha256=manifest_sha,
            sourcePinsSha256=manifest['sourcePinsSha256'], trainingWholeSeries=totals, **queue,
            providerRequests=0, strictEligibleMaps=0, deployable=False)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root), indent=2, allow_nan=False))
