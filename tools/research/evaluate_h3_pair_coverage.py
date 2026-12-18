"""Paired, non-deployable study of H3 draft pair coverage on fixed development windows."""
import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
import platform
import shutil
from statistics import median
import subprocess

import numpy as np
import scipy
import sklearn
from threadpoolctl import threadpool_limits

import ablate_h3_inputs as experiment
import check_h3_feature_scale as units
import compare_h3_preliminary as base
from audit_wallachia_client_stats import read_pinned, require
from evaluate_h3_profiles import snapshot
from post_draft_fit import fit_candidate

PLAN = base.EVIDENCE / 's3-04-h3-pair-coverage-effect-plan.json'
PLAN_SHA = 'd9645b4eaebb546ed92b202f914bcc4f70891b56fcd87743cff91bfc697d7c39'
REPORT = base.EVIDENCE / 's3-04-h3-pair-coverage-effect.json'
PROJECT = Path('tools/research/project_h3_pair_history.py')
BRIDGE = Path('tools/research/h3-pair-coverage.mts')
KEYS = ('alliesA', 'alliesB', 'enemies')


def weight(mean, count, possible):
    require(type(count) is int and 0 <= count <= possible, 'Invalid distinct combination count')
    if count == 0:
        require(mean is None, 'Zero observations must have no mean')
        return None
    require(type(mean) in (float, int) and math.isfinite(mean), 'Invalid pair mean')
    return mean * count / possible


def adjusted(means, coverage):
    a, b, counters = [weight(x, coverage[k], n) for x, k, n in zip(means, KEYS, (10, 10, 25), strict=True)]
    return [None if a is None or b is None else a - b, counters]


def attach(rows, projection):
    pairs = base.index(projection['rows'])
    require(set(pairs) == set(base.index(rows)), 'Missing or unexpected projection')
    result = {}
    for r in rows:
        mid = r['matchId']
        p = pairs[mid]
        values = adjusted(p['means'], r['historyCoverage'])
        require(None not in values, 'Unobserved pair block in frozen cohort')
        a, b, counters = p['means']
        require([a-b, counters] == r['inputs'][2:4]
                and np.allclose(values, p['adjusted'], rtol=0, atol=1e-12), 'Pair projection drift')
        result[mid] = values
    return result


def support(rows):
    counts = [r['historyCoverage'] for r in rows]
    return dict(maps=len(rows), smallestSideOnePair=sum(min(c['alliesA'], c['alliesB']) == 1 for c in counts),
                median={k: median(c[k] for c in counts) for k in KEYS},
                distinctCombinationsSummed={k: sum(c[k] for c in counts) for k in KEYS})


def variant(x, changes, name):
    require(name in ('H2', 'H3', 'ally', 'enemy', 'both'), 'Unknown coverage variant')
    values = x.copy()
    if name in ('ally', 'both'):
        values[:, 2] = changes[:, 0]
    if name in ('enemy', 'both'):
        values[:, 3] = changes[:, 1]
    return values


def parity(probes, expected):
    result = subprocess.run(['node', '--experimental-strip-types', str(BRIDGE)], text=True,
                            input=json.dumps(dict(mode='parity', models=probes), allow_nan=False),
                            capture_output=True, timeout=90, check=True)
    observed = np.asarray(json.loads(result.stdout))
    target = np.asarray(expected)
    require(observed.shape == target.shape and np.allclose(observed, target, atol=1e-12, rtol=0),
            'Python and TS scores differ')
    return int(target.size)


def run_fold(earlier, block, outcomes, pairs, meta, policy, plan):
    x, y = experiment.matrix(earlier, outcomes)
    x_val, y_val = experiment.matrix(block, outcomes)
    floor = policy['sampleFloors']['minEachLabelPerFittedOrScoredBlock']
    require(min(np.count_nonzero(y == k) for k in (0, 1)) >= floor, 'Insufficient class support')
    changes, changes_val = [np.asarray([pairs[r['matchId']] for r in rows]) for rows in (earlier, block)]
    predictions = {(mode, c): {} for mode in ('raw', 'scaled') for c in plan['grid']}
    probes, expected = [], []
    for name in plan['models']:
        train = variant(x, changes, name)
        validation = variant(x_val, changes_val, name)
        cols = list(range(2 if name == 'H2' else 6))
        for mode, scales in [('raw', np.ones(6)), ('scaled', units.scale_factors(train)[1])]:
            fitted, scored = (train * scales)[:, cols], (validation * scales)[:, cols]
            vectors = np.vstack((validation[:, cols], -validation[:, cols], np.zeros((1, len(cols)))))
            for c in plan['grid']:
                record, model = fit_candidate(fitted, y, scored, y_val, c, policy['fitting'])
                require(record['status'] == 'valid' and model is not None, 'Unconverged coverage candidate')
                p = model.predict_proba(scored)[:, 1]
                predictions[mode, c][name] = p
                expected.append(np.r_[p, 1-p, .5])
                probes.append(dict(vectors=vectors.tolist(), weights=model.coef_[0].tolist(),
                                   scales=scales[cols].tolist()))
    scored_rows = {k: base.score_rows(block, y_val, values, meta, plan['logLossClip'])
                   for k, values in predictions.items()}
    return scored_rows, parity(probes, expected)


def summarize(rows, original, plan):
    result = base.summary(rows)
    require((result['maps'], result['series']) == (original['maps'], original['series']), 'Scope drift')
    for key in ('H2', 'H3'):
        previous = original.get('metrics', original)[key]
        require(all(math.isclose(previous[k], v, rel_tol=0, abs_tol=1e-12)
                    for k, v in result['metrics'][key].items()), 'Baseline drift')
    result['differences'] = [experiment.difference(rows, name, reference, plan)
                             for name, reference in [('ally', 'H3'), ('enemy', 'H3'), ('both', 'H3'), ('both', 'H2')]]
    return result


def references(plan):
    pins = plan['pins']
    previous = read_pinned(experiment.PLAN, pins['rawPlan'])
    scale_plan = read_pinned(units.PLAN, pins['scalePlan'])
    raw = read_pinned(experiment.REPORT, pins['rawReport'])
    scaled = read_pinned(units.REPORT, pins['scaleReport'])
    require(scale_plan['rawReportSha256'] == scaled['rawReportSha256'] == pins['rawReport']
            and previous['cohorts'] == plan['cohorts'] and previous['rollingDiagnostic'] == plan['folds']
            and previous['grid'] == plan['grid'] and previous['bootstrap'] == plan['bootstrap']
            and previous['allowedWindows'] == plan['windows'] == ['train', 'validation'], 'Prior plan drift')
    for name, expected in {**raw['codeSha256'], Path(units.__file__).name: scaled['scriptSha256']}.items():
        require(sha256(Path(__file__).with_name(name).read_bytes().replace(b'\r\n', b'\n')).hexdigest() == expected,
                'Prior evaluator drift')
    controls = {(mode, s['C']): s for mode, ref in [('raw', raw), ('scaled', scaled)] for s in ref['matched']}
    return previous, controls


def evaluate(args):
    spec = read_pinned(PLAN, PLAN_SHA)
    plan, controls = references(spec)
    spec = dict(spec, logLossClip=plan['logLossClip'])
    # On Windows a bare python may resolve to the ML interpreter beside the current executable.
    interpreter = shutil.which(args.replay_python)
    require(interpreter is not None, 'Set --replay-python to the Python 3.14 interpreter')
    replay = subprocess.run([interpreter, '-B', str(PROJECT), '--archive-root', str(args.archive_root),
                             '--legacy', str(args.legacy), '--final', str(args.final)], text=True,
                            capture_output=True, timeout=150, check=True)
    projection = json.loads(replay.stdout)
    splits, meta, outcomes, policy = experiment.prepare(args.archive_root, plan)
    _, train, validation = splits[-1]
    pairs = attach(train + validation, projection)
    rolling, main, events = {k: [] for k in controls}, {}, []
    comparisons = 0
    for league, earlier, block in splits:
        results, checked = run_fold(earlier, block, outcomes, pairs, meta, policy, spec)
        comparisons += checked
        if league == spec['folds']['validationLeague']:
            main = results
        else:
            event = dict(leagueId=league, maps=len(block), pairedLossDelta=[])
            for (mode, c), rows in results.items():
                rolling[mode, c].extend(rows)
                metrics = base.summary(rows)['metrics']
                event['pairedLossDelta'].append(dict(mode=mode, C=c,
                                                     bothVsH3=metrics['both']['logLoss'] - metrics['H3']['logLoss']))
            events.append(event)
    matched = [dict(mode=mode, C=c, validation=summarize(main[mode, c], prior['validation'], spec),
                    rolling=summarize(rolling[mode, c], prior['rolling'], spec))
               for (mode, c), prior in controls.items()]
    return dict(format='h3-pair-coverage-effect-v1', scope=spec['scope'], planSha256=PLAN_SHA,
                versions=dict(python=platform.python_version(), numpy=np.__version__, scipy=scipy.__version__,
                              sklearn=sklearn.__version__, threads=1),
                support=dict(train=support(train), validation=support(validation)),
                historyMaps=projection['uniqueHistoryMaps'], scopedHistoryMaps=projection['externalHistoryMaps'],
                parity=dict(inputMaps=len(pairs), rawReplay=True, swappedSides=True, probabilityChecks=comparisons,
                            tolerance=1e-12), matched=matched, rollingEvents=events, trainingPerformed=True,
                calibration=False, lateScoring=False, independentTest=False, deployable=False,
                selectedModel=None, officialGateEvaluated=False,
                codeSha256={p.name: sha256(p.read_bytes().replace(b'\r\n', b'\n')).hexdigest()
                            for p in (Path(__file__), PROJECT, BRIDGE)})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive-root', type=Path, default=Path('.'))
    parser.add_argument('--legacy', type=Path, default=Path('.tools/h3-birmingham-1077862-pc2'))
    parser.add_argument('--final', type=Path, default=Path('.tools/h3-final-history'))
    parser.add_argument('--replay-python', default='python', help='Python 3.14 interpreter for the frozen history replay')
    parser.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    with threadpool_limits(limits=1):
        report = evaluate(args)
    snapshot(REPORT, report, args.verify)
    for result in report['matched']:
        print(result['mode'], result['C'], {k: result[k]['differences'][2]['logLoss']['delta']
                                          for k in ('validation', 'rolling')})
