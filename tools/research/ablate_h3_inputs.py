"""Paired H3 feature ablations on previously exposed training and validation maps."""
import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
import platform
import subprocess

import numpy as np
import scipy
import sklearn
from threadpoolctl import threadpool_limits

import compare_h3_preliminary as base
from audit_wallachia_client_stats import read_pinned, require
from evaluate_h3_profiles import snapshot
from post_draft_fit import fit_candidate, micros

PLAN = base.EVIDENCE / 's3-04-h3-controlled-ablation-plan.json'
PLAN_SHA = '01ca89d66802e7ee2c4ff0e328793d2e92bd19104a9032f729a0b89fee857428'
REPORT = base.EVIDENCE / 's3-04-h3-controlled-ablation.json'
PARITY = Path('tools/research/h3-ablation-parity.mts')
EARLY = ('train', 'validation')


def early_rows(groups, plan, r2, meta, windows):
    """Check original pairing and freeze membership before loading any labels."""
    require(set(groups) == set(EARLY) == set(plan['allowedWindows']), 'Unexpected window')
    selected = base.index([r for rows in groups.values() for r in rows])
    owners, opening = {}, {}
    for name in EARLY:
        rows = sorted(groups[name], key=lambda r: (micros(r['startedAt']), r['matchId']))
        require(base.cohort(rows) == plan['cohorts'][name], 'Frozen ID set changed')
        groups[name] = rows
        for row in rows:
            mid, series, start = row['matchId'], row['seriesKey'], micros(row['startedAt'])
            provider, sid = json.loads(series)
            require(provider == 'opendota' and sid.isdecimal() and sid != '1120991'
                    and owners.setdefault(sid, name) == name and row['window'] == name
                    and micros(windows[name]['from']) <= start < micros(windows[name]['until']),
                    'Series boundary, reserved ID or cutoff')
            require(mid in r2 and mid in meta, 'Missing R2 reference')
            original, x = r2[mid], row['inputs'][:6]
            require(original['nominalWindow'] == name and original['pairedEligible'] is True
                    and all(original[k] == row[k] for k in ('seriesKey', 'startedAt', 'teamASide'))
                    and x[:2] == [original['inputs'][k] for k in plan['featureOrder'][:2]],
                    'Unpaired H2 inputs')
            require(len(x) == 6 and all(type(v) in (float, int) and math.isfinite(v) for v in x)
                    and int(row['featureHistoryCutoffAtUs']) == opening.setdefault(sid, start)
                    and all(h not in selected or selected[h]['seriesKey'] != series for h in row['historyIds']),
                    'Bad vector or own-series history')
    require(set(selected) == {mid for mid, m in meta.items() if m['sourceSeriesId'] in owners
                              and m['seriesProvider'] == 'opendota'}, 'Incomplete series')
    return groups


def folds(groups, meta, diagnostic):
    """Chronologically replay the training events, then score validation separately."""
    earlier = []
    order = diagnostic['leagueOrder']
    by_event = {k: [] for k in order}
    for row in groups['train']:
        by_event[meta[row['matchId']]['leagueId']].append(row)
    require(len(by_event) == len(order) and diagnostic['validationLeague'] not in by_event
            and all(meta[r['matchId']]['leagueId'] == diagnostic['validationLeague'] for r in groups['validation']),
            'Unexpected validation league')
    result = []
    for league, block in [*by_event.items(), (diagnostic['validationLeague'], groups['validation'])]:
        require(block, 'Missing league')
        if earlier:
            require(max(micros(meta[r['matchId']]['completedAt']) for r in earlier)
                    < min(micros(r['startedAt']) for r in block), 'Training overlaps evaluation')
            result.append((league, earlier, block))
        earlier = earlier + block
    pooled = [r for _, _, rows in result[:-1] for r in rows]
    require([len(t) for _, t, _ in result[:-1]] == diagnostic['trainSizes']
            and [len(s) for _, _, s in result[:-1]] == diagnostic['scoredSizes']
            and len(base.index(pooled)) == diagnostic['pooledMaps']
            and base.cohort(pooled)['series'] == diagnostic['pooledSeries'], 'Rolling folds changed')
    return result


def prepare(root, plan):
    prior = read_pinned(base.PLAN, plan['priorPlanSha256'])
    require(plan['scope'] == prior['scope'] and plan['cohorts'] == {k: prior['cohorts'][k] for k in EARLY},
            'Not the same development sample')
    h = prior['inputs']
    pins = read_pinned(base.PINS, h['pins'])
    policy = base.load_local(root, pins['floors'])
    source = base.load_local(root, pins['h2'])
    ref = source['artifacts']['labels']
    require(source['evaluationBasis'] == plan['scope'] and source['independentTest'] is False
            and source['syntheticOnly'] is False and ref['sha256'] == h['originalR2Labels']
            and policy['fitting']['CGrid'] == plan['grid'], 'Wrong source or policy')
    train = read_pinned(base.EVIDENCE / 's3-04-h3-common-development-tables.json', h['training'])
    val = read_pinned(base.EVIDENCE / 's3-04-h3-dreamleague29-validation-extension.json', h['validation'])
    require(train['scope'] == val['scope'] == 'previously_exposed_development_only'
            and train['featureOrder']['H3'] == val['featureOrder']['H3'] == plan['featureOrder']
            and source['featureOrder'] == plan['featureOrder'][:2], 'Feature contract changed')
    windows = {w['name']: w for w in policy['windows']}
    meta = base.index(base.load_local(root, pins['meta']))
    groups = early_rows(dict(train=[r for r in train['rows'] if r['window'] == 'train'], validation=val['rows']),
                        plan, base.index(source['rows']), meta, windows)
    splits = folds(groups, meta, plan['rollingDiagnostic'])
    allowed = {r['matchId'] for rows in groups.values() for r in rows}
    data = base.load_local(root, ref)
    require(data['basis'] == 'verified_original_professional_map_receipts_canonical_A_B', 'Wrong outcome source')
    labels = base.index([r for r in data['rows'] if r['matchId'] in allowed])
    history = base.index([r for r in base.load_local(root, pins['history'])['maps'] if r['matchId'] in allowed])
    outcomes = {}
    for name, rows in groups.items():
        y = base.targets(rows, labels, history, meta, windows[name]['until'],
                         policy['sampleFloors']['minEachLabelPerFittedOrScoredBlock'])
        outcomes.update((r['matchId'], int(v)) for r, v in zip(rows, y, strict=True))
    return splits, meta, outcomes, policy


def matrix(rows, outcomes):
    return (np.asarray([r['inputs'][:6] for r in rows], dtype=float),
            np.asarray([outcomes[r['matchId']] for r in rows]))


def fit_grid(train, score, plan, policy):
    x, y = train
    x_val, y_val = score
    require(min(np.count_nonzero(y == k) for k in (0, 1))
            >= policy['sampleFloors']['minEachLabelPerFittedOrScoredBlock'], 'Insufficient training labels')
    models = {}
    for c in plan['grid']:
        models[c] = {}
        for name, features in plan['extraColumns'].items():
            cols = [0, 1, *features]
            require(cols == sorted(set(cols)) and cols[-1] < 6, 'Wrong subset')
            # The shared fitter uses the second block for a loss diagnostic only.
            record, model = fit_candidate(x[:, cols], y, x_val[:, cols], y_val, c, policy['fitting'])
            require(record['status'] == 'valid' and model is not None, 'Unconverged ablation')
            models[c][name] = (cols, model)
    return models


def parity(models, vectors, order):
    probes = np.vstack([vectors, -vectors, np.zeros((1, 6))])
    specs, probabilities = [], []
    for group in models.values():
        for name, (cols, model) in group.items():
            specs.append(dict(name=name, columns=cols, weights=model.coef_[0].tolist()))
            probabilities.append(model.predict_proba(probes[:, cols])[:, 1])
    payload = dict(order=order, probes=probes.tolist(), models=specs)
    node = subprocess.run(['node', '--experimental-strip-types', str(PARITY)], check=True,
                          text=True, input=json.dumps(payload, allow_nan=False), capture_output=True, timeout=60)
    observed = np.asarray(json.loads(node.stdout))
    expected = np.asarray(probabilities)
    n = len(vectors)
    require(expected.shape == observed.shape and np.allclose(expected, observed, atol=1e-12, rtol=0)
            and np.allclose(expected[:, :n] + expected[:, n:2*n], 1, atol=1e-12, rtol=0),
            'Parity or side reversal failed')
    return int(expected.size)


def difference(rows, candidate, reference, plan):
    paired = base.compare(rows, candidate, reference, plan['bootstrap'])
    paired['meanAbsoluteChange'] = float(np.mean([
        abs(r['predictions'][candidate]['probability'] - r['predictions'][reference]['probability']) for r in rows]))
    return paired


def summarize(rows, plan):
    result = base.summary(rows)
    result['vsH2'] = [difference(rows, name, 'H2', plan)
                      for name in ('H3', 'ally', 'enemy', 'tempo', 'kills', 'pairs', 'pace')]
    result['returnToFull'] = [difference(rows, 'H3', name, plan)
                              for name in ('noAlly', 'noEnemy', 'noTempo', 'noKills')]
    return result


def regularization_check(validation, plan):
    # Hold the feature set constant first, then hold C constant.
    rows = []
    for high, medium in zip(validation[1], validation[.1], strict=True):
        require(all(high[k] == medium[k] for k in ('matchId', 'seriesKey', 'label', 'league')),
                'Misaligned validation')
        rows.append(dict(high, predictions={'H2_C1': high['predictions']['H2'],
                                            'H2_C0.1': medium['predictions']['H2'],
                                            'H3_C0.1': medium['predictions']['H3']}))
    return [difference(rows, a, b, plan) for a, b in (
        ('H2_C0.1', 'H2_C1'), ('H3_C0.1', 'H2_C0.1'), ('H3_C0.1', 'H2_C1'))]


def evaluate(root):
    plan = read_pinned(PLAN, PLAN_SHA)
    splits, meta, outcomes, policy = prepare(root, plan)
    pooled = {c: [] for c in plan['grid']}
    validation, events = {}, []
    comparisons = 0
    for league, earlier, block in splits:
        train, score = matrix(earlier, outcomes), matrix(block, outcomes)
        models = fit_grid(train, score, plan, policy)
        comparisons += parity(models, np.vstack([train[0], score[0]]), plan['featureOrder'])
        event = dict(leagueId=league, trained=len(earlier), scored=len(block), series=base.cohort(block)['series'])
        event['matched'] = []
        for c, group in models.items():
            raw = {name: m.predict_proba(score[0][:, cols])[:, 1] for name, (cols, m) in group.items()}
            rows = base.score_rows(block, score[1], raw, meta, plan['logLossClip'])
            if league == plan['rollingDiagnostic']['validationLeague']:
                for item, original in zip(rows, block, strict=True):
                    item['matchId'] = original['matchId']
                validation[c] = rows
            else:
                pooled[c].extend(rows)
                measures = base.summary(rows)['metrics']
                event['matched'].append(dict(C=c, h2Correct=measures['H2']['correct'],
                                             h3Correct=measures['H3']['correct'],
                                             logLossDelta={k: v['logLoss'] - measures['H2']['logLoss']
                                                           for k, v in measures.items() if not k.startswith('no')
                                                           and k != 'H2'}))
        if event['matched']:
            events.append(event)
    files = [Path(__file__), PARITY] + [PARITY.with_name(n) for n in (
        'post_draft_fit.py', 'post_draft_evaluate.py', 'evaluate_h3_profiles.py', 'compare_h3_preliminary.py',
        'player-hero-inference.mts', 'audit_wallachia_client_stats.py')]
    return dict(format='h3-controlled-ablation-v1', scope=plan['scope'], planSha256=PLAN_SHA,
                cohorts=plan['cohorts'], trainingPerformed=True, selectedModel=None, calibration=False,
                lateScoring=False, independentTest=False, deployable=False, officialGateEvaluated=False,
                regularizationCheck=regularization_check(validation, plan),
                matched=[dict(C=c, validation=summarize(validation[c], plan), rolling=summarize(pooled[c], plan))
                         for c in plan['grid']], rollingEvents=events,
                parity=dict(comparisons=comparisons, tolerance=1e-12, passed=True),
                versions=dict(python=platform.python_version(), numpy=np.__version__, scipy=scipy.__version__,
                              sklearn=sklearn.__version__, threads=1),
                codeSha256={p.name: sha256(p.read_bytes().replace(b'\r\n', b'\n')).hexdigest() for p in files})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive-root', type=Path, default=Path('.'))
    parser.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    with threadpool_limits(limits=1):
        report = evaluate(args.archive_root)
    snapshot(REPORT, report, args.verify)
    for result in report['matched']:
        print(result['C'], {k: result[k]['vsH2'][0]['logLoss'] for k in ('validation', 'rolling')})
