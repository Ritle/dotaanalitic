"""Paired evaluation of the frozen role-practice development protocol."""
import argparse
import json
import subprocess
from pathlib import Path

import numpy as np
from scipy.special import logit
from threadpoolctl import threadpool_limits

from audit_wallachia_client_stats import read_pinned, require
from evaluate_h3_profiles import (LABELS, REFERENCE, REFERENCE_SHA, digest, pair_interval,
                                  probabilities, snapshot)
from freeze_h3_role_practice import MODELS, PLAN
from player_hero_fit import validate_input
from post_draft_evaluate import metrics
from post_draft_fit import calibrate, choose_candidate, environment, fit_candidate, micros

PLAN_SHA = 'fbc1899ce930abf5a7f063d9ff6d60e527b24ffb3e476a44e1e48fd9d9cb837d'
SELECTION = PLAN.with_name('s3-04-h3-role-practice-selection.json')
FIT = PLAN.with_name('s3-04-h3-role-practice-fit.json')
PREDICTIONS = PLAN.with_name('s3-04-h3-role-practice-predictions.json')
RESULT = PLAN.with_name('s3-04-h3-role-practice-evaluation.json')
PARITY = Path(__file__).with_name('h3-role-practice-parity.mts')
VARIANTS = ('baselineRaw', 'baselineCal', 'augmentedRaw', 'augmentedCal')


def fit(plan, verify):
    ref = read_pinned(REFERENCE, REFERENCE_SHA)
    early_sha = ref['artifacts']['fit-input.json']
    source = read_pinned(Path(ref['directory']) / 'fit-input.json', early_sha)
    require(source['syntheticOnly'] is False and source['labelsSha256'] == plan['verifiedLabelsSha256ForLaterFit'],
            'Wrong source of training outcomes')
    early = validate_input(source)
    planned = {m['matchId']: m for m in plan['maps'] if m['window'] in early and m['inWholeSeriesComparison']}
    require(set(planned) == {r['matchId'] for block in early.values() for r in block}, 'Early cohort mismatch')
    features, labels = {}, {}
    for window, rows in early.items():
        vectors = []
        for r in rows:
            m = planned[r['matchId']]
            require(m['window'] == window and m['seriesKey'] == r['seriesKey']
                    and micros(m['startedAt']) == int(r['cutoffAtUs']) and
                    m['inputs'][:2] == [r['inputs'][k] for k in plan['featureOrder'][:2]], 'Early binding mismatch')
            vectors.append(m['inputs'])
        features[window] = np.asarray(vectors)
        labels[window] = np.asarray([int(r['label']) for r in rows])
    models, estimators = {}, {}
    for name, n in zip(MODELS, (2, 3), strict=True):
        candidates = [fit_candidate(features['train'][:, :n], labels['train'], features['validation'][:, :n],
                                    labels['validation'], c, plan['fit']) for c in plan['fit']['CGrid']]
        records = [record for record, _ in candidates]
        best = choose_candidate(records)
        if best is None:
            models[name] = {'status': 'insufficient', 'reason': 'no_converged_candidate', 'candidates': records}
            continue
        estimator = next(est for record, est in candidates if record == best)
        estimators[name] = estimator
        models[name] = {'status': 'fitted', 'featureOrder': plan['featureOrder'][:n], 'intercept': 0,
                        'coefficients': estimator.coef_[0].tolist(), 'selectedC': best['C'], 'candidates': records}
    code = [Path(__file__), PARITY] + [PARITY.with_name(f) for f in ('player-hero-inference.mts',
            'player_hero_fit.py', 'post_draft_fit.py', 'post_draft_evaluate.py', 'evaluate_h3_profiles.py',
            'freeze_h3_role_practice.py', 'audit_wallachia_client_stats.py')]
    bindings = {'planSha256': PLAN_SHA, 'referenceSha256': REFERENCE_SHA, 'earlyInputSha256': early_sha,
                'codeSha256': {p.name: digest(p) for p in code}, 'environment': environment(), 'deployable': False}
    snapshot(SELECTION, {'format': 'h3-role-selection-v1', **bindings, 'models': models}, verify)
    for name, estimator in estimators.items():
        z = estimator.decision_function(features['calibration'][:, :len(models[name]['coefficients'])])
        models[name]['calibration'] = calibrate(z, labels['calibration'], plan['calibration'])
    baseline, old = models['H2'], ref['models']['H2']
    if baseline.get('calibration', {}).get('status') == 'fitted':
        tol = plan['parityTolerance']
        require(baseline['selectedC'] == old['selectedC'] and np.allclose(baseline['coefficients'],
                old['coefficients'], rtol=0, atol=tol) and abs(baseline['calibration']['temperature']
                - old['calibration']['temperature']) <= tol, 'H2 baseline reproduction failed')
    snapshot(FIT, {'format': 'h3-role-fit-v1', **bindings, 'selectionSha256': digest(SELECTION),
                   'models': models, 'developmentLabelsUsed': False}, verify)
    return models, estimators


def check_parity(plan, models, estimators):
    vectors = np.array([m['inputs'] for m in plan['maps']])
    probes = np.vstack((vectors, -vectors, np.zeros((1, 3)), [[1000]*3, [-1000]*3, [.4, .2, 0]]))
    expected = probabilities(probes, models, estimators)
    proc = subprocess.run(['node', '--experimental-strip-types', str(PARITY)],
                          input=json.dumps({'vectors': probes.tolist(), 'models': models}),
                          text=True, capture_output=True, check=True, timeout=60)
    actual = np.asarray(json.loads(proc.stdout))
    require(actual.shape == expected.shape and np.isfinite(actual).all(), 'Invalid TS inference output')
    error = float(np.max(np.abs(actual - expected)))
    return {'comparisons': int(expected.size), 'maxAbsoluteError': error, 'passed': error <= plan['parityTolerance']}


def late_cohort(plan):
    rows = [m for m in plan['maps'] if m['window'] == 'development_test' and m['inWholeSeriesComparison']]
    window = plan['partitions']['development_test']
    require(len(rows) == len({r['matchId'] for r in rows}) == window['wholeSeriesComparisonMaps'] and
            len({r['seriesKey'] for r in rows}) == window['wholeObservedSeries'], 'Wrong late cohort')
    return rows


def evaluate(plan, models, estimators, verify):
    report = {'format': 'h3-role-practice-evaluation-v1', 'scope': plan['scope'], 'deployable': False,
              'independentTest': False, 'planSha256': PLAN_SHA, 'fitSha256': digest(FIT)}
    if any(m.get('calibration', {}).get('status') != 'fitted' for m in models.values()):
        return report | {'decision': 'insufficient', 'reason': 'fit_or_calibration'}
    report['parity'] = check_parity(plan, models, estimators)
    if not report['parity']['passed']:
        return report | {'decision': 'insufficient', 'reason': 'parity'}
    cohort = late_cohort(plan)
    values = probabilities(np.array([r['inputs'] for r in cohort]), models, estimators)
    predictions = [{'matchId': r['matchId'], 'seriesKey': r['seriesKey'], 'startedAt': r['startedAt'],
                    'scores': dict(zip(VARIANTS, v.tolist(), strict=True))} for r, v in zip(cohort, values, strict=True)]
    snapshot(PREDICTIONS, {'format': 'h3-role-development-probabilities-v1', 'deployable': False,
                           'fitSha256': report['fitSha256'], 'parity': report['parity'], 'rows': predictions}, verify)
    report['predictionSha256'] = digest(PREDICTIONS)
    report['labelsSha256'] = plan['verifiedLabelsSha256ForLaterFit']
    source = read_pinned(LABELS, report['labelsSha256'])
    labels = {r['matchId']: r for r in source['rows']}
    require(len(labels) == len(source['rows']) and source['basis'] ==
            'verified_original_professional_map_receipts_canonical_A_B', 'Wrong label source')
    policy_path = 'tools/research/player-hero-experiment-policy.json'
    policy = read_pinned(policy_path, plan['inputs'][policy_path])
    bounds = next(w for w in policy['windows'] if w['name'] == 'development_test')
    rows = []
    for r in predictions:
        label = labels[r['matchId']]
        evidence = label['sourceEvidence']
        require(type(label['teamAWon']) is bool and evidence['receiptId'] == label['receiptId'] and
                micros(bounds['from']) <= micros(r['startedAt']) < micros(label['completedAt']) < micros(bounds['until'])
                and micros(label['completedAt']) <= micros(evidence['receiptFetchedAt']) <= micros(label['verifiedAt']),
                'Invalid professional outcome provenance')
        scores = {k: {'probability': p, 'logit': float(logit(np.clip(p, 1e-15, 1-1e-15)))} for k, p in r['scores'].items()}
        rows.append({'seriesKey': r['seriesKey'], 'label': label['teamAWon'], 'predictions': scores})
    n = len(rows)
    window = plan['partitions']['development_test']
    wins = sum(r['label'] for r in rows)
    series = len({r['seriesKey'] for r in rows})
    coverage = n / window['plannedTargets']
    report['counts'] = {'maps': n, 'series': series, 'winsA': wins, 'plannedTargets': window['plannedTargets'],
                        'h2Eligible': window['h2Eligible'], 'coverage': coverage}
    floors = plan['sampleFloors']
    if (n < floors['developmentTestMaps'] or series < floors['developmentTestSeries'] or
            min(wins, n-wins) < floors['minEachLabelPerFittedOrScoredBlock'] or coverage < .80):
        return report | {'decision': 'insufficient', 'reason': 'coverage_or_sample_floor'}
    summaries = {k: metrics(rows, k) for k in VARIANTS}
    intervals = pair_interval(rows, plan['evaluation']['bootstrap'])
    gates = {'logLossIntervalBelowZero': intervals['logLoss']['upper'] < 0,
             'brierNotWorse': summaries['augmentedCal']['brier'] <= summaries['baselineCal']['brier'],
             'eceWithinLimit': summaries['augmentedCal']['ece'] <= .10}
    return report | {'metrics': summaries, 'pairedDifferences': intervals, 'gates': gates,
                     'decision': 'positive_research_only' if all(gates.values()) else 'no_positive_development_signal'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['fit', 'evaluate', 'verify'])
    mode = parser.parse_args().mode
    plan = read_pinned(PLAN, PLAN_SHA)
    with threadpool_limits(limits=1):
        models, estimators = fit(plan, verify=mode != 'fit')
        if mode != 'fit':
            result = evaluate(plan, models, estimators, verify=mode == 'verify')
            snapshot(RESULT, result, verify=mode == 'verify')
            print(json.dumps({k: v for k, v in result.items() if k != 'metrics'}))
