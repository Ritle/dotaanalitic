"""Post-hoc sensitivity to the units of the four additional H3 inputs."""
import argparse
from hashlib import sha256
import math
from pathlib import Path

import numpy as np
from threadpoolctl import threadpool_limits

import ablate_h3_inputs as experiment
import compare_h3_preliminary as base
from audit_wallachia_client_stats import read_pinned, require
from evaluate_h3_profiles import snapshot

PLAN = base.EVIDENCE / 's3-04-h3-feature-scale-plan.json'
PLAN_SHA = 'b8f857d2e257fe52c8cd77b42d00b0a6c144655ec8cb9004b8d0ac4ed9e87544'
REPORT = base.EVIDENCE / 's3-04-h3-feature-scale.json'


def scale_factors(train):
    require(train.ndim == 2 and train.shape[1] == 6 and train.size > 0 and np.isfinite(train).all(),
            'Invalid training inputs')
    rms = np.sqrt(np.mean(np.square(train), axis=0))
    require(np.isfinite(rms).all() and (rms > 0).all(), 'Missing scale')
    anchor = math.hypot(*rms[:2]) / math.sqrt(2)
    factors = np.r_[1., 1., anchor / rms[2:]]
    require(np.isfinite(factors).all() and (factors > 0).all(), 'Invalid factors')
    return rms, factors


def compare(rows, raw, plan):
    current = base.summary(rows)
    require(current['maps'] == raw['maps'] and current['series'] == raw['series']
            and current['metrics']['H2'] == raw['metrics']['H2'], 'H2 or cohort drift')
    baseline = current['metrics']['H2']
    contrasts = {}
    for key, metrics in current['metrics'].items():
        if key == 'H2':
            continue
        corrected = lost = 0
        changes = []
        for r in rows:
            a, b = (r['predictions'][k]['probability'] for k in (key, 'H2'))
            changes.append(abs(a - b))
            if (a >= .5) != (b >= .5):
                if (a >= .5) == r['label']:
                    corrected += 1
                else:
                    lost += 1
        contrasts[key] = dict(logLossDelta=metrics['logLoss'] - baseline['logLoss'],
                              brierDelta=metrics['brier'] - baseline['brier'],
                              corrected=corrected, lost=lost, meanAbsoluteChange=float(np.mean(changes)))
    return dict(maps=current['maps'], series=current['series'], H2=baseline, H3=current['metrics']['H3'],
                fullVsH2=experiment.difference(rows, 'H3', 'H2', plan), contrasts=contrasts)


def evaluate(root):
    spec = read_pinned(PLAN, PLAN_SHA)
    plan = read_pinned(experiment.PLAN, spec['rawPlanSha256'])
    raw = read_pinned(experiment.REPORT, spec['rawReportSha256'])
    require(raw['planSha256'] == experiment.PLAN_SHA == spec['rawPlanSha256'], 'Raw plan drift')
    for name, expected in raw['codeSha256'].items():
        data = Path(__file__).with_name(name).read_bytes().replace(b'\r\n', b'\n')
        require(sha256(data).hexdigest() == expected, 'Raw evaluator drift')
    splits, meta, outcomes, policy = experiment.prepare(root, plan)
    pooled = {c: [] for c in plan['grid']}
    validation, scales = {}, []
    comparisons = 0
    for league, earlier, block in splits:
        x, y = experiment.matrix(earlier, outcomes)
        rms, factors = scale_factors(x)
        x_val, y_val = experiment.matrix(block, outcomes)
        train, score = x * factors, x_val * factors
        scales.append(dict(leagueId=league, fittedMaps=len(x), rms=rms.tolist(), factors=factors.tolist()))
        models = experiment.fit_grid((train, y), (score, y_val), plan, policy)
        comparisons += experiment.parity(models, np.vstack((train, score)), plan['featureOrder'])
        for c, group in models.items():
            probabilities = {}
            for name, (cols, model) in group.items():
                probabilities[name] = model.predict_proba(score[:, cols])[:, 1]
                raw_logits = x_val[:, cols] @ (model.coef_[0] * factors[cols])
                require(np.allclose(raw_logits, model.decision_function(score[:, cols]), atol=1e-12, rtol=0),
                        'Raw vector parity failed')
            rows = base.score_rows(block, y_val, probabilities, meta, plan['logLossClip'])
            if league == plan['rollingDiagnostic']['validationLeague']:
                validation[c] = rows
            else:
                pooled[c].extend(rows)
    results = []
    for setting in raw['matched']:
        c = setting['C']
        results.append(dict(C=c, validation=compare(validation[c], setting['validation'], plan),
                            rolling=compare(pooled[c], setting['rolling'], plan)))
    return dict(format='h3-feature-scale-sensitivity-v1', scope=spec['scope'], planSha256=PLAN_SHA,
                scriptSha256=sha256(Path(__file__).read_bytes().replace(b'\r\n', b'\n')).hexdigest(),
                rawReportSha256=spec['rawReportSha256'], scales=scales, matched=results,
                parity=dict(comparisons=comparisons, tolerance=1e-12, passed=True),
                trainingPerformed=True, selectedModel=None, calibration=False, lateScoring=False,
                independentTest=False, deployable=False, officialGateEvaluated=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive-root', type=Path, default=Path('.'))
    parser.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    with threadpool_limits(limits=1):
        report = evaluate(args.archive_root)
    snapshot(REPORT, report, args.verify)
    for item in report['matched']:
        print(item['C'], {k: item[k]['fullVsH2']['logLoss'] for k in ('validation', 'rolling')})
