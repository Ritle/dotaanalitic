"""Fit and score the registered H2/mid-economy comparison on exposed development maps."""
import argparse
import json
import subprocess
from pathlib import Path

import numpy as np
from scipy.special import logit
from threadpoolctl import threadpool_limits

from audit_h3_training_profiles import index
from audit_wallachia_client_stats import read_pinned, require
from evaluate_h3_profiles import LABELS, REFERENCE, REFERENCE_SHA, digest, pair_interval, probabilities, snapshot
from evaluate_h3_role_practice import VARIANTS, late_cohort
from freeze_h3_mid_economy import COHORT, EXTRA, MODELS, PLAN
from player_hero_fit import ORDER, POLICY_PATH, validate_input
from post_draft_evaluate import metrics
from post_draft_fit import calibrate, choose_candidate, environment, fit_candidate, micros

PLAN_SHA = 'b287e5380fca46c6fba3468e3ccad4d98b62c84c5948f94db7623467f7a68eba'
SELECTION, FIT, PREDICTIONS, RESULT = (PLAN.with_name(f's3-04-h3-mid-economy-{stage}.json')
                                      for stage in ('selection', 'fit', 'predictions', 'evaluation'))
PARITY = Path(__file__).with_name('h3-mid-economy-parity.mts')


def fit(plan, verify):
    ref = read_pinned(REFERENCE, REFERENCE_SHA)
    early_sha = ref['artifacts']['fit-input.json']
    source = read_pinned(Path(ref['directory']) / 'fit-input.json', early_sha)
    require(not source['syntheticOnly'] and source['labelsSha256'] == plan['verifiedLabelsSha256ForLaterFit']
            and plan['featureOrder'] == ORDER + EXTRA and plan['baselineFeatureCount'] == len(ORDER)
            and plan['fit']['models'] == plan['calibration']['models'] == MODELS, 'Unexpected training inputs')
    splits = validate_input(source)
    planned = index([r for r in plan['maps'] if r['window'] in splits and r['inWholeSeriesComparison']])
    require(planned.keys() == {r['matchId'] for block in splits.values() for r in block}, 'Early cohort differs')
    x, y = {}, {}
    for window, block in splits.items():
        vectors = []
        for r in block:
            m = planned[r['matchId']]
            require(m['seriesKey'] == r['seriesKey'] and m['window'] == window and micros(m['startedAt']) ==
                    int(r['cutoffAtUs']) and m['inputs'][:2] == [r['inputs'][k] for k in ORDER], 'Early binding differs')
            vectors.append(m['inputs'])
        x[window] = np.asarray(vectors)
        y[window] = np.asarray([int(r['label']) for r in block])
    models, estimators = {}, {}
    for name, size in zip(MODELS, (len(ORDER), len(plan['featureOrder'])), strict=True):
        candidates = [fit_candidate(x['train'][:, :size], y['train'], x['validation'][:, :size], y['validation'],
                                    c, plan['fit']) for c in plan['fit']['CGrid']]
        records = [record for record, _ in candidates]
        best = choose_candidate(records)
        if best is None:
            models[name] = {'status': 'insufficient', 'reason': 'no_converged_candidate', 'candidates': records}
            continue
        est = next(est for record, est in candidates if record == best)
        estimators[name] = est
        models[name] = {'status': 'fitted', 'featureOrder': plan['featureOrder'][:size], 'selectedC': best['C'],
                        'coefficients': est.coef_[0].tolist(), 'intercept': 0, 'candidates': records}
    code = [Path(__file__), PARITY] + [PARITY.with_name(f) for f in ('player-hero-inference.mts', 'player_hero_fit.py',
            'post_draft_fit.py', 'post_draft_evaluate.py', 'evaluate_h3_profiles.py', 'evaluate_h3_role_practice.py',
            'freeze_h3_mid_economy.py', 'audit_h3_training_profiles.py', 'audit_wallachia_client_stats.py')]
    bindings = {'planSha256': PLAN_SHA, 'earlyInputSha256': early_sha, 'referenceSha256': REFERENCE_SHA,
                'environment': environment(), 'codeSha256': {p.name: digest(p) for p in code}, 'deployable': False}
    snapshot(SELECTION, {'format': 'h3-mid-economy-selection-v1', **bindings, 'models': models}, verify)
    for name, est in estimators.items():
        z = est.decision_function(x['calibration'][:, :len(models[name]['coefficients'])])
        models[name]['calibration'] = calibrate(z, y['calibration'], plan['calibration'])
    base, previous = models['H2'], ref['models']['H2']
    if base.get('calibration', {}).get('status') == 'fitted':
        tol = plan['parityTolerance']
        require(base['selectedC'] == previous['selectedC'] and np.allclose(base['coefficients'],
                previous['coefficients'], rtol=0, atol=tol) and abs(base['calibration']['temperature'] -
                previous['calibration']['temperature']) <= tol, 'Baseline H2 differs from reference')
    snapshot(FIT, {'format': 'h3-mid-economy-fit-v1', **bindings, 'selectionSha256': digest(SELECTION),
                   'models': models, 'developmentLabelsUsed': False}, verify)
    return models, estimators


def parity(plan, models, estimators):
    all_inputs = np.asarray([r['inputs'] for r in plan['maps']])
    size = len(plan['featureOrder'])
    probes = np.vstack((all_inputs, -all_inputs, np.zeros(size), np.full(size, 1000), np.full(size, -1000),
                        np.eye(size), -np.eye(size)))
    expected = probabilities(probes, models, estimators)
    proc = subprocess.run(['node', '--experimental-strip-types', str(PARITY)],
                          input=json.dumps({'vectors': probes.tolist(), 'models': models}),
                          text=True, capture_output=True, check=True, timeout=60)
    actual = np.asarray(json.loads(proc.stdout))
    require(actual.shape == expected.shape and np.isfinite(actual).all(), 'Invalid TS probabilities')
    error = float(np.max(np.abs(expected - actual)))
    return {'comparisons': int(expected.size), 'maxAbsoluteError': error, 'passed': error <= plan['parityTolerance']}


def score_rows(predictions, labels, window):
    by_id = index(labels['rows'])
    require(labels['basis'] == 'verified_original_professional_map_receipts_canonical_A_B', 'Unverified label source')
    rows = []
    for r in predictions:
        label = by_id[r['matchId']]
        evidence = label['sourceEvidence']
        require(type(label['teamAWon']) is bool and label['receiptId'] == evidence['receiptId'] and
                micros(window['from']) <= micros(r['startedAt']) < micros(label['completedAt']) < micros(window['until'])
                and micros(label['completedAt']) <= micros(evidence['receiptFetchedAt']) <= micros(label['verifiedAt']),
                'Invalid outcome provenance')
        scores = {k: {'probability': p, 'logit': float(logit(np.clip(p, 1e-15, 1-1e-15)))} for k, p in r['scores'].items()}
        rows.append({'seriesKey': r['seriesKey'], 'label': label['teamAWon'], 'predictions': scores})
    return rows


def evaluate(plan, models, estimators, verify):
    report = {'format': 'h3-mid-economy-evaluation-v1', 'scope': plan['scope'], 'independentTest': False,
              'deployable': False, 'planSha256': PLAN_SHA, 'fitSha256': digest(FIT)}
    if any(models[name].get('calibration', {}).get('status') != 'fitted' for name in MODELS):
        return report | {'decision': 'insufficient', 'reason': 'fit_or_calibration'}
    report['parity'] = parity(plan, models, estimators)
    if not report['parity']['passed']:
        return report | {'decision': 'insufficient', 'reason': 'parity'}
    cohort = late_cohort(plan)
    values = probabilities(np.asarray([m['inputs'] for m in cohort]), models, estimators)
    predictions = [{k: m[k] for k in ('matchId', 'seriesKey', 'startedAt')} |
                   {'scores': dict(zip(VARIANTS, v.tolist(), strict=True))} for m, v in zip(cohort, values, strict=True)]
    snapshot(PREDICTIONS, {'format': 'h3-mid-economy-development-probabilities-v1', 'deployable': False,
                           'fitSha256': report['fitSha256'], 'rows': predictions}, verify)
    report.update(predictionSha256=digest(PREDICTIONS), labelsSha256=plan['verifiedLabelsSha256ForLaterFit'])
    parent = read_pinned(COHORT, plan['inputs'][COHORT.as_posix()])
    policy = read_pinned(POLICY_PATH, parent['inputs']['tools/research/player-hero-experiment-policy.json'])
    bounds = next(w for w in policy['windows'] if w['name'] == 'development_test')
    rows = score_rows(predictions, read_pinned(LABELS, report['labelsSha256']), bounds)
    n = len(rows)
    series = len({r['seriesKey'] for r in rows})
    wins = sum(r['label'] for r in rows)
    partition = plan['partitions']['development_test']
    coverage = n / partition['plannedTargets']
    report['counts'] = dict(partition, maps=n, series=series, winsA=wins, coverage=coverage)
    floors = plan['sampleFloors']
    if (n < floors['developmentTestMaps'] or series < floors['developmentTestSeries'] or coverage < .80
            or min(wins, n-wins) < floors['minEachLabelPerFittedOrScoredBlock']):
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
