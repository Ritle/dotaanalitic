"""Freeze a paired, development-only experiment without reading any outcome rows."""
import argparse
import json
from collections import defaultdict
from math import isfinite
from pathlib import Path

from audit_h3_training_profiles import DATASET, META, REPORT as EARLY, build_report, index
from audit_wallachia_client_stats import as_instant, read_pinned, require

PILOT = 'docs/evidence/s3-04-h3-wallachia-full-client.json'
POLICY = 'tools/research/player-hero-experiment-policy.json'
RECEIPT = 'docs/evidence/s3-04-player-hero-experiment-dataset.json'
REPORT = 'docs/evidence/s3-04-h3-profile-comparison-plan.json'
SPLITS = ('train', 'validation', 'calibration', 'development_test')
FEATURES = ['eloLogit', 'observedHeroPracticeLog90Delta', 'moveSpeedDeltaPer10', 'attackRangeDeltaPer100']


def deltas(sides, team_a):
    require(team_a in ('radiant', 'dire'), 'Unknown team A side')
    result = []
    for key, unit in [('move_speed', 10), ('attack_range', 100)]:
        values = [sides[side][key] for side in ('radiant', 'dire')]
        require(all(isinstance(v, (int, float)) and isfinite(v) for v in values), 'Incomplete side means')
        diff = values[0] - values[1]
        result.append(round((diff if team_a == 'radiant' else -diff) / unit, 12))
    return result


def check_series(rows, memberships):
    observed = defaultdict(set)
    windows = {}
    for row in rows:
        key = row['seriesKey']
        require(key and windows.setdefault(key, row['window']) == row['window'], 'Unknown or split series')
        observed[key].add(row['matchId'])
    for key, ids in observed.items():
        require(ids == memberships.get(key), 'Incomplete or mismatched observed series')


def build_plan():
    validation = build_report(validation=True)
    inputs = {**validation['inputs'],
              EARLY: '96c295951e48e501702cbbf6cb710535ce96582c651dbebdec71d5f725dc06b4',
              PILOT: '1a162239505fbb55302c479f41142d88816fbc07524a26b89d006d55883aa5a8',
              POLICY: '32785db3ae5c7e227940c44fa2be5bfd1a9be747ab9cf4479e4a39932be810c9',
              RECEIPT: '1075421650e452d0c4104593769610391a8b4e6f8f2bed623db69696708fb2a0'}
    def load(path):
        return read_pinned(path, inputs[path])
    policy = load(POLICY)
    receipt = load(RECEIPT)
    dataset = load(DATASET)
    targets = index(dataset['rows'])
    early = load(EARLY)
    pilot = load(PILOT)
    require(receipt['artifacts']['dataset.json'] == inputs[DATASET], 'Wrong labels receipt')
    memberships = defaultdict(set)
    for m in index(load(META)).values():
        if m['seriesProvider'] and m['sourceSeriesId']:
            key = json.dumps([m['seriesProvider'], m['sourceSeriesId']], separators=(',', ':'))
            memberships[key].add(m['matchId'])
    rows = []
    def append(profile, window, revision, sides):
        target = targets[profile['matchId']]
        require(target['pairedEligible'] and target['nominalWindow'] == window and
                target['startedAt'] == profile['startedAt'], 'Target differs from frozen cohort')
        if window == 'development_test':
            require(json.loads(target['seriesKey']) == ['opendota', profile['seriesId']], 'Pilot series mismatch')
        else:
            require(target['teamASide'] == profile['teamASide'] and
                    target['seriesKey'] == profile['seriesKey'], 'Profile binding mismatch')
        baseline = [target['inputs'][field] for field in FEATURES[:2]]
        require(all(isfinite(v) for v in baseline), 'Missing H2 input')
        side = target['teamASide']
        rows.append({'matchId': target['matchId'], 'seriesKey': target['seriesKey'], 'window': window,
                     'startedAt': target['startedAt'], 'teamASide': side, 'clientRevision': revision,
                     'inputs': baseline + deltas(sides, side)})
    for profile in early['maps'] + validation['maps']:
        append(profile, profile['nominalWindow'], profile['revision'], profile)
    for profile in pilot['maps']:
        sides = {s: {k: v['client'] for k, v in profile[s].items()} for s in ('radiant', 'dire')}
        append(profile, 'development_test', profile['clientRevision'], sides)
    index(rows)
    check_series(rows, memberships)
    partitions = {}
    for window in policy['windows']:
        name = window['name']
        if name not in SPLITS:
            continue
        members = [r for r in rows if r['window'] == name]
        require(all(as_instant(window['from']) <= as_instant(r['startedAt']) < as_instant(window['until'])
                    for r in members), 'Map outside temporal partition')
        all_h2 = {r['matchId'] for r in targets.values() if r['pairedEligible'] and r['nominalWindow'] == name}
        scope = set(index(pilot['maps'])) if name == 'development_test' else all_h2
        require(set(index(members)) == scope, 'Missing preregistered map')
        partitions[name] = {'from': window['from'], 'untilExclusive': window['until'],
                            'h2EligibleInWindow': len(all_h2), 'scopeMaps': len(scope),
                            'maps': len(members), 'wholeObservedSeries': len({r['seriesKey'] for r in members})}
    rows.sort(key=lambda r: (SPLITS.index(r['window']), r['startedAt'], int(r['matchId'])))
    return {'format': 'h3-two-client-features-development-protocol-v1',
            'scope': 'previously_exposed_development_only_late_evaluation_Wallachia_9',
            'deployable': False, 'scoringPerformed': False, 'trainingPerformed': False,
            'inputs': inputs, 'verifiedLabelsSha256ForLaterFit': receipt['artifacts']['labels.json'],
            'featureOrder': FEATURES, 'baselineFeatureCount': 2,
            'contrast': 'mean of five A minus mean of five B, speed / 10 and range / 100, round 12 decimals',
            'modelFamily': 'paired L2 logistic regressions H2 and H2_with_two_client_features',
            'fit': policy['fitting'] | {'models': ['H2', 'H2_with_two_client_features']},
            'calibration': policy['calibration'] | {'models': ['H2', 'H2_with_two_client_features'],
                                                     'cohort': 'identical_frozen_calibration_maps'},
            'sampleFloors': policy['sampleFloors'], 'parityTolerance': policy['environment']['parityTolerance'],
            'evaluation': {'unit': 'one_map_uniform', 'primary': 'mean_calibrated_logloss_augmented_minus_H2',
                           'bootstrap': policy['evaluation']['bootstrap'], 'seriesSort': 'lexical_seriesKey',
                           'coverageDenominator': '111_frozen_pilot_maps_report_whole_late_window_separately',
                           'secondary': ['raw_and_calibrated_log_loss_Brier_ECE_accuracy_both_models',
                                         'paired_Brier_delta', 'map_and_series_counts'],
                           'ece': '10_equal_width_bins_of_team_A_probability_final_bin_includes_one',
                           'logLoss': 'natural_log_clip_probabilities_to_[1e-15,1-1e-15]',
                           'positive': 'floors_and_parity_pass_and_paired_coverage>=0.80_and_primary_CI_upper<0'
                                       '_and_calibrated_Brier_delta<=0_and_augmented_calibrated_ECE<=0.10',
                           'insufficient': 'failed_floor_provenance_parity_or_calibration;no_raw_fallback',
                           'otherValidResult': 'no_positive_development_signal',
                           'changesAfterMetrics': 'preserve_first_result_new_experiment_for_any_revision'},
            'validationCoverage': validation['partitions']['validation'],
            'validationRevisions': validation['revisions'], 'latestSourceCaptureAt': validation['assembledAt'],
            'partitions': partitions, 'maps': rows}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    mode = parser.parse_args().mode
    plan = build_plan()
    if mode == 'verify':
        require(plan == json.loads(Path(REPORT).read_bytes()), 'Frozen comparison protocol differs')
    else:
        with Path(REPORT).open('x', encoding='utf8', newline='\n') as out:
            head = {k: v for k, v in plan.items() if k != 'maps'}
            out.write(json.dumps(head, indent=2)[:-2] + ',\n  "maps": [\n')
            out.write(',\n'.join('    ' + json.dumps(r) for r in plan['maps']) + '\n  ]\n}\n')
    print(json.dumps(plan['partitions']))
