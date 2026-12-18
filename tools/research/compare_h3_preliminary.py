"""Paired raw-score diagnostic on already exposed H3 development maps only."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import platform
import subprocess

import numpy as np
from scipy.special import logit
import scipy
import sklearn
from threadpoolctl import threadpool_limits

from audit_wallachia_client_stats import read_pinned, require
from evaluate_h3_profiles import pair_interval, snapshot
from post_draft_evaluate import metrics
from post_draft_fit import choose_candidate, fit_candidate, micros

PINS = Path('tools/research/h3-expansion-source-pins.json')
LATE_INPUT = Path('.tools/h3-wallachia-recovery/h3-wallachia-supplemented-20261217-r1.json')
EVIDENCE = Path('docs/evidence')
PLAN = EVIDENCE / 's3-04-h3-preliminary-plan.json'
PLAN_SHA = '6a39e95bf7179c7599673c6723fb5c2d28035fdff02d11c88d854ebf8410df8a'
REPORT = EVIDENCE / 's3-04-h3-preliminary-comparison.json'
PARITY = Path('tools/research/h3-preliminary-parity.mts')
LATE = 'development_test'


def load_local(root, ref):
    path = Path(ref['path'])
    return read_pinned(path if path.is_file() else root / path, ref['sha256'])


def index(rows):
    result = {r['matchId']: r for r in rows}
    require(len(rows) == len(result), 'Duplicate map in archive')
    return result


def cohort(rows):
    ids = json.dumps([r['matchId'] for r in rows], separators=(',', ':')) + '\n'
    return dict(maps=len(rows), series=len({r['seriesKey'] for r in rows}),
                orderedIdsSha256=hashlib.sha256(ids.encode()).hexdigest())


def select_groups(groups, r2, plan, windows):
    # Reject overlaps before dropping any series. Calibration is inventory only.
    seen, owners = set(), {}
    selected = {}
    for name, group in groups.items():
        opening = {}
        for r in group:
            mid, series, start = r['matchId'], r['seriesKey'], micros(r['startedAt'])
            provider, sid = json.loads(series)
            require(provider == 'opendota' and sid.isdecimal() and sid != '1120991'
                    and mid not in seen and owners.setdefault(sid, name) == name,
                    'Duplicate map, reserved series or split series')
            seen.add(mid)
            require(r['window'] == name and micros(windows[name]['from']) <= start < micros(windows[name]['until']),
                    'Wrong temporal window')
            opening[sid] = min(start, opening.get(sid, start))
        if name == 'calibration':
            require(len(group) == plan['calibration']['inventory'], 'Calibration inventory drift')
            continue
        missing = {json.loads(r['seriesKey'])[1] for r in group if r['matchId'] not in r2}
        require(sorted(missing) == (plan['excludedLateSeriesWithoutFullR2'] if name == LATE else []),
                'Unexpected R2 exclusions')
        kept = []
        for r in group:
            sid = json.loads(r['seriesKey'])[1]
            if sid in missing:
                continue
            original, x = r2[r['matchId']], r['inputs']
            require(r['teamASide'] in ('radiant', 'dire') and original['pairedEligible'] is True
                    and original['nominalWindow'] == name
                    and all(original[k] == r[k] for k in ('seriesKey', 'startedAt', 'teamASide'))
                    and x[:2] == [original['inputs'][k] for k in ('eloLogit', 'observedHeroPracticeLog90Delta')],
                    'H2 identity or input drift')
            require(len(x) == plan['models']['H3WithProfiles']
                    and all(type(v) in (float, int) and math.isfinite(v) for v in x)
                    and int(r['featureHistoryCutoffAtUs']) == opening[sid]
                    and not (set(r['historyIds']) & {q['matchId'] for q in group if q['seriesKey'] == r['seriesKey']}),
                    'Invalid vector or own-series H3 history')
            kept.append(r)
        kept.sort(key=lambda r: (micros(r['startedAt']), r['matchId']))
        require(cohort(kept) == plan['cohorts'][name], 'Frozen cohort drift')
        selected[name] = kept
    require(set(selected) == set(plan['cohorts']) and 'calibration' in groups, 'Missing window')
    return selected


def prepare(root, plan):
    h = plan['inputs']
    pins = read_pinned(PINS, h['pins'])
    policy = load_local(root, pins['floors'])
    source = load_local(root, pins['h2'])
    ref = source['artifacts']['labels']
    require(source['evaluationBasis'] == plan['scope'] and source['independentTest'] is False
            and source['syntheticOnly'] is False and ref['sha256'] == h['originalR2Labels']
            and policy['fitting']['CGrid'] == plan['grid'], 'Wrong source or policy')
    train = read_pinned(EVIDENCE / 's3-04-h3-common-development-tables.json', h['training'])
    validation = read_pinned(EVIDENCE / 's3-04-h3-dreamleague29-validation-extension.json', h['validation'])
    calibration = read_pinned(EVIDENCE / 's3-04-h3-ewc-1118590-calibration.json', h['calibrationInventoryCanonical'])
    late = read_pinned(LATE_INPUT, h['developmentCanonical'])
    require(late['scope'] == plan['scope'] and calibration['independentDisposition'] == 'excluded_as_previously_exposed'
            and train['scope'] == validation['scope'] == 'previously_exposed_development_only', 'Wrong cohort')
    order = train['featureOrder']
    require(order == validation['featureOrder'] == late['featureOrder'] == calibration['featureOrder']
            and order['H2'] == source['featureOrder'] and len(order['H3WithProfiles']) == 14
            and all(order[k] == order['H3WithProfiles'][:n] for k, n in plan['models'].items()), 'Feature order')
    windows = {w['name']: w for w in policy['windows']}
    groups = select_groups(dict(train=[r for r in train['rows'] if r['window'] == 'train'],
                                validation=validation['rows'], calibration=calibration['rows'],
                                development_test=late['rows']), index(source['rows']), plan, windows)
    meta = index(load_local(root, pins['meta']))
    selected = index([r for group in groups.values() for r in group])
    series = {json.loads(r['seriesKey'])[1] for r in selected.values()}
    require(set(selected) == {m for m, r in meta.items() if r['sourceSeriesId'] in series
                              and r['seriesProvider'] == 'opendota'}, 'Incomplete development series')
    return groups, order, policy, windows, meta, ref, pins['history']


def verified_label(row, label, game, metadata, until):
    mid, start = row['matchId'], micros(row['startedAt'])
    end = micros(label['completedAt'])
    evidence = label['sourceEvidence']
    require(label['matchId'] == game['matchId'] == metadata['matchId'] == mid
            and game['isPro'] is True and metadata['seriesProvider'] == 'opendota'
            and game['seriesId'] == metadata['sourceSeriesId'] == json.loads(row['seriesKey'])[1]
            and start == int(game['startedAtUs']) == micros(metadata['startedAt'])
            and start < end < micros(until) and end == int(game['completedAtUs']) == micros(metadata['completedAt'])
            and end <= micros(label['verifiedAt']) and end <= micros(evidence['receiptFetchedAt']) == int(game['fetchedAtUs'])
            and evidence['receiptId'] == label['receiptId'] and evidence['payloadSha256'] == game['receiptSha256'],
            'Unverified professional result or receipt')
    require(type(game['radiantWin']) is bool and type(label['teamAWon']) is bool
            and row['teamASide'] in ('radiant', 'dire')
            and label['teamAWon'] == (game['radiantWin'] == (row['teamASide'] == 'radiant')), 'Wrong outcome side')
    return int(label['teamAWon'])


def targets(rows, labels, history, meta, until, floor):
    values = []
    for r in rows:
        mid = r['matchId']
        require(mid in labels and mid in history, 'Missing verified result')
        values.append(verified_label(r, labels[mid], history[mid], meta[mid], until))
    require(min(values.count(1), values.count(0)) >= floor, 'Insufficient class support')
    return np.asarray(values)


def raw_predictions(estimators, vectors):
    return {key: model.predict_proba(vectors[:, :model.n_features_in_])[:, 1]
            for key, model in estimators.items()}


def parity(order, estimators, x):
    probes = np.vstack([x, -x, np.zeros((1, x.shape[1]))])
    data = dict(order=order, coefficients=[m.coef_[0].tolist() for m in estimators.values()],
                vectors=probes.tolist())
    node = subprocess.run(['node', '--experimental-strip-types', str(PARITY)], check=True,
                          text=True, input=json.dumps(data, allow_nan=False), capture_output=True, timeout=60)
    observed = np.asarray(json.loads(node.stdout))
    expected = np.column_stack(list(raw_predictions(estimators, probes).values()))
    n = len(x)
    require(expected.shape == observed.shape and np.allclose(expected, observed, atol=1e-12, rtol=0)
            and np.allclose(expected[:n] + expected[n:2*n], 1, atol=1e-12, rtol=0),
            'Raw parity or side reversal failed')
    return dict(comparisons=int(expected.size), tolerance=1e-12, passed=True)


def fit(x, y, x_val, y_val, plan, policy):
    selected, fixed, summary = {}, {}, {}
    for key, width in plan['models'].items():
        candidates = [fit_candidate(x[:, :width], y, x_val[:, :width], y_val, c, policy) for c in plan['grid']]
        records = [r for r, _ in candidates]
        fixed[key] = next(m for r, m in candidates if r['C'] == 1)
        best = choose_candidate(records)
        require(best is not None and fixed[key] is not None, 'Model did not converge')
        selected[key] = next(m for r, m in candidates if r == best)
        summary[key] = dict(selectedC=best['C'], candidates=records)
    return selected, fixed, summary


def score_rows(rows, y, predictions, meta, clip):
    require(all(len(p) == len(rows) and np.isfinite(p).all() and ((0 <= p) & (p <= 1)).all()
                for p in predictions.values()), 'Invalid raw scores')
    scored = []
    for i, (row, label) in enumerate(zip(rows, y, strict=True)):
        values = {k: dict(probability=float(p[i]), logit=float(logit(np.clip(p[i], clip, 1 - clip))))
                  for k, p in predictions.items()}
        scored.append(dict(seriesKey=row['seriesKey'], league=meta[row['matchId']]['leagueId'],
                           label=bool(label), predictions=values))
    return scored


def summary(rows):
    result = {}
    for key in rows[0]['predictions']:
        m = metrics(rows, key)
        result[key] = {k: m[k] for k in ('correct', 'accuracy', 'logLoss', 'brier', 'ece')}
    return dict(maps=len(rows), series=len({r['seriesKey'] for r in rows}), metrics=result)


def compare(rows, candidate, reference, bootstrap):
    corrected = lost = 0
    pairs = []
    for row in rows:
        a, b = (row['predictions'][k] for k in (candidate, reference))
        correct_a, correct_b = ((v['probability'] >= .5) == row['label'] for v in (a, b))
        corrected += int(correct_a and not correct_b)
        lost += int(correct_b and not correct_a)
        # Reuse the paired bootstrap's two internal keys with raw scores on both sides.
        pairs.append(dict(seriesKey=row['seriesKey'], label=row['label'],
                          predictions=dict(augmentedCal=a, baselineCal=b)))
    return dict(candidate=candidate, reference=reference, corrected=corrected, lost=lost,
                **pair_interval(pairs, bootstrap))


def evaluate(root):
    plan = read_pinned(PLAN, PLAN_SHA)
    groups, order, policy, windows, meta, ref, archive = prepare(root, plan)
    source = load_local(root, ref)
    require(source['basis'] == 'verified_original_professional_map_receipts_canonical_A_B', 'Wrong label provenance')
    labels, history = index(source['rows']), index(load_local(root, archive)['maps'])
    floor = policy['sampleFloors']['minEachLabelPerFittedOrScoredBlock']

    def outcomes(name):
        return targets(groups[name], labels, history, meta, windows[name]['until'], floor)

    def scored(name, y, estimators):
        return score_rows(groups[name], y, raw_predictions(estimators, matrices[name]), meta, plan['logLossClip'])

    matrices = {k: np.asarray([r['inputs'] for r in rows], dtype=float) for k, rows in groups.items()}
    y, y_val = outcomes('train'), outcomes('validation')
    models, fixed, selection = fit(matrices['train'], y, matrices['validation'], y_val, plan, policy['fitting'])
    vectors = np.vstack(list(matrices.values()))
    checks = {k: parity(order['H3WithProfiles'], estimators, vectors)
              for k, estimators in [('fixed', fixed), ('selected', models)]}
    validation = scored('validation', y_val, fixed)
    late = scored(LATE, outcomes(LATE), models)
    openers = {}
    for row in late:
        openers.setdefault(row['seriesKey'], row)
    files = [Path(__file__), PARITY] + [PARITY.with_name(n) for n in (
        'post_draft_fit.py', 'post_draft_evaluate.py', 'evaluate_h3_profiles.py', 'player-hero-inference.mts')]
    return dict(format='h3-preliminary-development-comparison-v1', scope=plan['scope'], planSha256=PLAN_SHA,
                officialGateEvaluated=False, independentTest=False, deployable=False, calibration=plan['calibration'],
                trainingPerformed=True, featureOrder=order, selection=selection, parity=checks,
                cohorts=plan['cohorts'], excludedLateSeriesWithoutFullR2=plan['excludedLateSeriesWithoutFullR2'],
                validationFixedC1=summary(validation), development=summary(late),
                differences=[compare(late, a, b, plan['bootstrap']) for a, b in plan['pairs']],
                bootstrap=plan['bootstrap'], developmentOpeners=summary(list(openers.values())),
                developmentByLeague={k: summary([r for r in late if r['league'] == k])
                                     for k in sorted({r['league'] for r in late})},
                versions=dict(python=platform.python_version(), numpy=np.__version__, scipy=scipy.__version__,
                              sklearn=sklearn.__version__, threads=1),
                codeSha256={p.name: hashlib.sha256(p.read_bytes().replace(b'\r\n', b'\n')).hexdigest() for p in files})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive-root', type=Path, default=Path('.'))
    parser.add_argument('--verify', action='store_true', help='Require an identical existing aggregate report')
    args = parser.parse_args()
    with threadpool_limits(limits=1):
        report = evaluate(args.archive_root)
    snapshot(REPORT, report, args.verify)
    print(json.dumps(report['development'], allow_nan=False))
