"""Freeze the H3 development training membership including DreamLeague 1065960."""
import argparse
from datetime import datetime
import json
from math import isfinite
from pathlib import Path

from audit_h3_expansion import digest, index
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague_1065960_cross_event import (
    BASELINE, BUILD, CAMPAIGN, CHECKPOINT, EXTERNAL_IDS, ROOT, SERIES, TARGET_IDS, report,
)
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require
from run_h3_training_campaign import load_campaign


PROOF = (
    ROOT / 'docs/evidence/s3-04-h3-dreamleague28-1065960-cross-event-reproduction.json',
    '366d47697e6a373a628b9e6d96b88b88792bae008f5ccd39d43980bdc4c5eae8',
)
LEGACY_SCOPE = (
    ROOT / 'tools/research/player-hero-conditional-future-policy.json',
    '77fa352544f4938e8b1cd69a2772894cff6b34df4b954e97677d36ea10ce388f',
)
JANUARY_SCOPE = (
    ROOT / 'docs/evidence/h2-january-joint-window-owner-selection-20261211.json',
    '159b6f94c4d3f970cb97093a562c01ed383cdd0a9630f91081bdfb59f127beab',
)
SERIES_KEY = json.dumps(['opendota', SERIES], separators=(',', ':'))
BASE_FEATURES = ('eloLogit', 'observedHeroPracticeLog90Delta')


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def frozen_training(state, context, checkpoint):
    record, = checkpoint['rounds']
    targets = record['targets']
    require(record['decision'] == 'accepted' and len(set(targets)) == len(targets),
            'Parent campaign must have one accepted whole series')
    builds, clocks = context['builds'].copy(), context['clocks'].copy()
    add_observations(record, builds, clocks)
    audit, audited = audit_rows(context['sources'], builds, clocks, verified_client_profiles=context['profiles'])
    require(audit['strictEligibleMaps'] == 0 and all(audited[mid]['complete'] for mid in targets),
            'Parent campaign lacks verified training coverage')
    rows = {**context['rows'], **{mid: audited[mid] for mid in targets}}
    membership = training_whole_series(state, rows)
    require({k: membership[k] for k in BASELINE} == checkpoint['trainingWholeSeries'] == BASELINE,
            'Frozen training membership differs from parent')
    return rows, membership


def check_boundaries(h2, train_members, new_targets, external, windows):
    eligible = index(h2['rows'])
    target_ids = {row['matchId'] for row in new_targets}
    external_ids = {row['matchId'] for row in external}
    external_series = {json.dumps(['opendota', row['nativeSeriesId']], separators=(',', ':')) for row in external}
    require(h2['independentTest'] is False and h2['syntheticOnly'] is False, 'Expected exposed development dataset')
    require(target_ids.isdisjoint(train_members) and external_ids.isdisjoint(eligible)
            and all(row['seriesKey'] not in external_series for row in eligible.values()),
            'Cross-event source or new target was already enrolled')
    series_members = {mid for mid, row in eligible.items() if row['seriesKey'] == SERIES_KEY}
    require(target_ids == series_members == set(TARGET_IDS) and all(eligible[mid]['nominalWindow'] == 'train'
            and eligible[mid]['pairedEligible'] is True for mid in target_ids), 'Incomplete or split target series')
    protected = {mid: row for mid, row in eligible.items() if row['nominalWindow'] in (
        'validation', 'calibration', 'development_test')}
    protected_series = {row['seriesKey'] for row in protected.values()} - {None}
    train_ids = set(train_members) | target_ids
    require(train_ids.isdisjoint(protected) and all(eligible[mid]['nominalWindow'] == 'train'
            and eligible[mid]['seriesKey'] not in protected_series for mid in train_ids),
            'Development folds overlap by map or series')
    last_target = max(datetime.fromisoformat(eligible[mid]['startedAt']) for mid in train_ids)
    require(all(last_target < datetime.fromisoformat(window['fromInclusive']) for window in windows.values()),
            'Training target overlaps an independent window')
    ledger = {mid: [row['nominalWindow'], row['seriesKey']] for mid, row in protected.items()}
    return {'protectedDevelopmentMapCount': len(ledger), 'protectedDevelopmentMembershipSha256': digest(canonical(ledger)),
            'mapOverlap': 0, 'seriesOverlap': 0, 'lastTrainingTargetAt': last_target.isoformat(),
            'checkedIndependentWindows': windows, 'independentTargetsAdded': 0}


def build(archive, dreamleague_valve):
    context = load_campaign(CAMPAIGN)
    state = context['state']
    checkpoint = read_pinned(*CHECKPOINT)
    exact = report(archive, dreamleague_valve, context=context)
    require(canonical(exact) == canonical(read_pinned(*PROOF)), 'Offline coverage proof differs')
    rows, before = frozen_training(state, context, checkpoint)
    parent_maps = {mid for key in before['series'] for mid in state['membership'][key]['sourceMapIds']}
    require(len(parent_maps) == before['maps'] and state['membership'][SERIES_KEY]['status'] == 'complete_map_list'
            and set(state['membership'][SERIES_KEY]['sourceMapIds']) == set(TARGET_IDS),
            'Nonunique parent maps or incomplete target series')
    legacy = read_pinned(*LEGACY_SCOPE)['proposedRegistration']
    january = read_pinned(*JANUARY_SCOPE)['proposedWindow']
    h2 = context['sources']['h2']
    targets = index(h2['rows'])
    additions = [targets[mid] for mid in TARGET_IDS]
    guard = check_boundaries(h2, parent_maps, additions, exact['externalMaps'], {
        'legacyProposal': {'fromInclusive': legacy['from'], 'untilExclusive': legacy['until']},
        'januaryProposal': {k: january[k] for k in ('fromInclusive', 'untilExclusive')},
    })
    admitted = []
    for row in additions:
        mid, side = row['matchId'], row['teamASide']
        data = exact['results'][mid]
        history = data['crossEventWithNewDonor']
        require(history['covered'] is True and rows[mid]['tags'] is True and side in ('radiant', 'dire')
                and set(row['inputs']) == set(BASE_FEATURES) and all(isfinite(x) for x in row['inputs'].values())
                and set(history['historyIds']).intersection(EXTERNAL_IDS) == {EXTERNAL_IDS[0]}
                and set(history['historyIds']).isdisjoint(TARGET_IDS), 'New training inputs fail coverage or identity')
        direction = 1 if side == 'radiant' else -1
        speed, attack_range = data['profile']
        admitted.append({'matchId': mid, 'seriesKey': SERIES_KEY, 'startedAt': row['startedAt'],
                         'featureHistoryCutoffAt': exact['cutoffAt'], 'serverBuild': BUILD, 'teamASide': side,
                         'h2Inputs': row['inputs'], 'profileInputs': {'moveSpeedDeltaPer10': direction * speed / 10,
                         'attackRangeDeltaPer100': direction * attack_range / 100}, 'historyCoverage': history})
    after = training_whole_series(state, {**rows, **{mid: {**rows[mid], 'complete': True} for mid in TARGET_IDS}})
    require(set(after['series']) == set(before['series']) | {SERIES_KEY}
            and after['wholeSeries'] == before['wholeSeries'] + 1 and after['maps'] == before['maps'] + 2,
            'Frozen revision must add only the two maps from one whole series')
    return {'format': 'h3-development-training-membership-v1', 'scope': 'previously_exposed_train_only',
            'sourcePinsSha256': checkpoint['sourcePinsSha256'],
            'inputs': {path.name: sha for path, sha in (CHECKPOINT, PROOF, LEGACY_SCOPE, JANUARY_SCOPE)},
            'before': {k: before[k] for k in BASELINE}, 'after': {k: after[k] for k in BASELINE},
            'series': {key: state['membership'][key]['sourceMapIds'] for key in after['series']},
            'additions': admitted, 'featureSourceOnly': [EXTERNAL_IDS[0]], 'excludedLateSource': [EXTERNAL_IDS[1]],
            'independentBoundaries': guard, 'strictEligibleMaps': 0, 'providerRequests': 0,
            'trainingPerformed': False, 'independentTestPerformed': False, 'deployable': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt_root', type=Path)
    parser.add_argument('dreamleague_valve_archive', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.receipt_root, args.dreamleague_valve_archive), indent=2, allow_nan=False))
