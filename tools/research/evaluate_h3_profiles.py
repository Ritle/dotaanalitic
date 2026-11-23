"""Frozen Wallachia 9 development comparison. Run from the repository root."""
import argparse
import hashlib
import json
import math
import os
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from scipy.special import expit, logit
from threadpoolctl import threadpool_limits

from audit_wallachia_client_stats import read_pinned, require
from player_hero_fit import validate_input
from post_draft_evaluate import block_draws, losses, metrics
from post_draft_fit import calibrate, choose_candidate, environment, fit_candidate, micros

PLAN = Path('docs/evidence/s3-04-h3-profile-comparison-plan.json')
PLAN_SHA = 'dba52bc4f361ea33e024972020d9e5f029bb0ecbc2c3db29a0690eeece775513'
REFERENCE = Path('docs/evidence/s3-04-player-hero-experiment-fit.json')
REFERENCE_SHA = '66118158f3da78a57b39b5637b4c54f0a67b5d085f6861075db16db8c424e367'
SELECTION = PLAN.with_name('s3-04-h3-profile-selection.json')
FIT = PLAN.with_name('s3-04-h3-profile-fit.json')
RESULT = PLAN.with_name('s3-04-h3-profile-evaluation.json')
PARITY = Path('tools/research/h3-profile-parity.mts')
LABELS = Path('.tools/s304-hero-dataset-r1/labels.json')
NAMES = ('H2', 'H2_with_two_client_features')


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def snapshot(path, data, verify):
    if path.exists() or verify:
        require(json.loads(path.read_bytes()) == data, f'Frozen snapshot differs: {path}')
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        temporary = Path(tmp.name)
        tmp.write((json.dumps(data, indent=2, allow_nan=False) + '\n').encode())
    try:
        try:
            os.link(temporary, path)
        except FileExistsError:
            require(json.loads(path.read_bytes()) == data, 'Conflicting concurrent snapshot')
    finally:
        temporary.unlink()


def fit(plan, verify):
    reference = read_pinned(REFERENCE, REFERENCE_SHA)
    directory = Path(reference['directory'])
    source = read_pinned(directory / 'fit-input.json', reference['artifacts']['fit-input.json'])
    require(source['labelsSha256'] == plan['verifiedLabelsSha256ForLaterFit'] and
            source['syntheticOnly'] is False, 'Wrong H2 training inputs')
    early = validate_input(source)
    planned = {m['matchId']: m for m in plan['maps'] if m['window'] != 'development_test'}
    require(set(planned) == {r['matchId'] for block in early.values() for r in block}, 'Early rows differ')
    matrices, labels = {}, {}
    for window, rows in early.items():
        inputs = []
        for row in rows:
            m = planned[row['matchId']]
            require((m['window'], m['seriesKey'], micros(m['startedAt'])) ==
                    (window, row['seriesKey'], int(row['cutoffAtUs'])) and
                    m['inputs'][:2] == [row['inputs'][k] for k in plan['featureOrder'][:2]], 'Early join mismatch')
            inputs.append(m['inputs'])
        matrices[window] = np.asarray(inputs)
        labels[window] = np.asarray([int(r['label']) for r in rows])
    models, estimators = {}, {}
    for name, n in zip(NAMES, (2, 4)):
        candidates = [fit_candidate(matrices['train'][:, :n], labels['train'],
                                    matrices['validation'][:, :n], labels['validation'], c, plan['fit'])
                      for c in plan['fit']['CGrid']]
        records = [r for r, _ in candidates]
        best = choose_candidate(records)
        require(best is not None, 'Insufficient: no converged model')
        est = next(e for r, e in candidates if r == best)
        estimators[name] = est
        models[name] = {'status': 'fitted', 'selectedC': best['C'], 'candidates': records,
                        'coefficients': est.coef_[0].tolist(), 'intercept': 0, 'featureOrder': plan['featureOrder'][:n]}
    code = [Path(__file__), PARITY, PARITY.with_name('player-hero-inference.mts')] + [
        PARITY.with_name(f) for f in ('player_hero_fit.py', 'post_draft_fit.py', 'post_draft_evaluate.py',
                                      'audit_wallachia_client_stats.py', 'player-hero-experiment-policy.json')]
    bindings = {'planSha256': PLAN_SHA, 'referenceSha256': REFERENCE_SHA,
                'earlyInputSha256': reference['artifacts']['fit-input.json'], 'environment': environment(),
                'codeSha256': {p.name: digest(p) for p in code}, 'deployable': False}
    snapshot(SELECTION, {**bindings, 'models': models, 'calibrationPerformed': False}, verify)
    for name, est in estimators.items():
        n = len(models[name]['coefficients'])
        z = est.decision_function(matrices['calibration'][:, :n])
        models[name]['calibration'] = calibrate(z, labels['calibration'], plan['calibration'])
    old, new = reference['models']['H2'], models['H2']
    require(old['selectedC'] == new['selectedC'] and
            np.allclose(new['coefficients'], old['coefficients'], rtol=0, atol=plan['parityTolerance']) and
            abs(new['calibration']['temperature'] - old['calibration']['temperature']) <= plan['parityTolerance'],
            'H2 baseline reproduction failed')
    snapshot(FIT, {**bindings, 'selectionSha256': digest(SELECTION), 'models': models,
                   'developmentLabelsUsed': False}, verify)
    return models, estimators


def probabilities(vectors, models, estimators):
    columns = []
    for name, est in estimators.items():
        values = vectors[:, :len(models[name]['coefficients'])]
        columns.extend([est.predict_proba(values)[:, 1],
                        expit(est.decision_function(values) / models[name]['calibration']['temperature'])])
    return np.column_stack(columns)


def check_parity(plan, models, estimators):
    vectors = np.asarray([m['inputs'] for m in plan['maps']])
    probes = np.vstack((vectors, -vectors, np.zeros((1, 4)), np.full((1, 4), 1000), np.full((1, 4), -1000)))
    independent = subprocess.run(['node', '--experimental-strip-types', str(PARITY)],
                                 input=json.dumps({'order': plan['featureOrder'], 'models': models,
                                                   'vectors': probes.tolist()}), text=True,
                                 capture_output=True, check=True, timeout=60)
    observed = np.asarray(json.loads(independent.stdout))
    expected = probabilities(probes, models, estimators)
    require(observed.shape == expected.shape, 'Parity output shape')
    error = float(np.max(np.abs(observed - expected)))
    return {'comparisons': int(expected.size), 'maxAbsoluteError': error,
            'passed': math.isfinite(error) and error <= plan['parityTolerance']}


def pair_interval(rows, policy):
    groups = {}
    for r in rows:
        delta = np.subtract(losses(r, 'augmentedCal'), losses(r, 'baselineCal'))
        groups.setdefault(r['seriesKey'], []).append(delta)
    blocks = [groups[k] for k in sorted(groups)]
    sums, sizes = np.array([np.sum(b, axis=0) for b in blocks]), np.array([len(b) for b in blocks])
    draws = block_draws(len(blocks), policy['replicates'], policy['seed'])
    samples = sums[draws].sum(axis=1) / sizes[draws].sum(axis=1)[:, None]
    bounds = np.quantile(samples, [.025, .975], axis=0, method='linear')
    return {key: {'delta': float(sums[:, i].sum() / sizes.sum()),
                  'lower': float(bounds[0, i]), 'upper': float(bounds[1, i])}
            for i, key in enumerate(('logLoss', 'brier'))}


def evaluate(plan, models, estimators):
    base = {'scope': plan['scope'], 'deployable': False, 'independentTest': False, 'planSha256': PLAN_SHA,
            'fitSha256': digest(FIT), 'labelsSha256': plan['verifiedLabelsSha256ForLaterFit']}
    if any(model['calibration']['status'] != 'fitted' for model in models.values()):
        return {**base, 'decision': 'insufficient', 'reason': 'calibration'}
    parity = check_parity(plan, models, estimators)
    base['parity'] = parity
    if not parity['passed']:
        return {**base, 'decision': 'insufficient', 'reason': 'parity'}
    maps = [m for m in plan['maps'] if m['window'] == 'development_test']
    pred = probabilities(np.asarray([m['inputs'] for m in maps]), models, estimators)
    source = read_pinned(LABELS, base['labelsSha256'])
    labels = {r['matchId']: r for r in source['rows']}
    require(len(labels) == len(source['rows']) and source['basis'] ==
            'verified_original_professional_map_receipts_canonical_A_B', 'Wrong label source')
    rows = []
    variants = ['baselineRaw', 'baselineCal', 'augmentedRaw', 'augmentedCal']
    for m, values in zip(maps, pred, strict=True):
        label = labels[m['matchId']]
        require(type(label['teamAWon']) is bool and micros(m['startedAt']) < micros(label['completedAt'])
                < micros(plan['partitions']['development_test']['untilExclusive'])
                and micros(label['verifiedAt']) >= micros(label['completedAt'])
                and label['sourceEvidence']['receiptId'] == label['receiptId'], 'Invalid outcome provenance')
        # Preserve raw probabilities for Brier/ECE and apply the registered clip for log loss only.
        scores = {k: {'probability': float(p), 'logit': float(logit(np.clip(p, 1e-15, 1-1e-15)))}
                  for k, p in zip(variants, values)}
        rows.append({'seriesKey': m['seriesKey'], 'label': label['teamAWon'], 'predictions': scores})
    floors = plan['sampleFloors']
    n, series = len(rows), len({r['seriesKey'] for r in rows})
    wins = sum(r['label'] for r in rows)
    window = plan['partitions']['development_test']
    base['counts'] = {'maps': n, 'series': series, 'winsA': wins, 'scopeMaps': window['scopeMaps'],
                      'h2EligibleInWindow': window['h2EligibleInWindow']}
    if (n < floors['developmentTestMaps'] or series < floors['developmentTestSeries']
            or min(wins, n-wins) < floors['minEachLabelPerFittedOrScoredBlock'] or n/window['scopeMaps'] < .80):
        return {**base, 'decision': 'insufficient', 'reason': 'sample_or_coverage'}
    summaries = {name: metrics(rows, name) for name in variants}
    intervals = pair_interval(rows, plan['evaluation']['bootstrap'])
    gates = {'logLossIntervalBelowZero': intervals['logLoss']['upper'] < 0,
             'brierNotWorse': summaries['augmentedCal']['brier'] <= summaries['baselineCal']['brier'],
             'eceWithinLimit': summaries['augmentedCal']['ece'] <= .10}
    return {**base, 'metrics': summaries, 'pairedDifferences': intervals, 'gates': gates,
            'decision': 'positive_research_only' if all(gates.values()) else 'no_positive_development_signal'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['fit', 'evaluate', 'verify'])
    mode = parser.parse_args().mode
    plan = read_pinned(PLAN, PLAN_SHA)
    with threadpool_limits(limits=1):
        models, estimators = fit(plan, verify=mode != 'fit')
        if mode != 'fit':
            result = evaluate(plan, models, estimators)
            snapshot(RESULT, result, verify=mode == 'verify')
            print(json.dumps({k: v for k, v in result.items() if k != 'metrics'}))
