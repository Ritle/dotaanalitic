"""Numerical reduction for the DL31 journal. Admission and result attestation belong to PostgreSQL's caller."""
from conditional_future_evaluate import POLICY, infer_predictions, validate_bundle
from player_hero_evaluate import ANNOTATIONS, VARIANTS, bootstrap, metrics


def build_ledger(rows, features, labels, artifact):
    ledger = []
    for mid in sorted(rows, key=int):
        source = rows[mid]
        reasons = list(source['reasons'])
        label = annotations = None
        if mid in features:
            predictions = infer_predictions(artifact, features[mid]['inputs'])
            label, annotations = labels[mid]['teamAWon'], features[mid]['annotations']
            if any(value is None for value in predictions.values()):
                reasons.append('PAIRED_PREDICTIONS_UNAVAILABLE')
        else:
            predictions = dict.fromkeys(VARIANTS)
            reasons.append('PAIRED_INPUT_UNAVAILABLE')
        ledger.append({**source, 'pairedEligible': source['pairedEligible'] and not reasons,
                       'reasons': sorted(set(reasons)), 'predictions': predictions,
                       'label': label, 'annotations': annotations})
    incomplete = {row['seriesKey'] for row in ledger if not row['pairedEligible']} - {None}
    for row in ledger:
        if row['seriesKey'] in incomplete:
            row['pairedEligible'] = False
            row['reasons'] = sorted(set(row['reasons'] + ['SERIES_HAS_UNAVAILABLE_MEMBER']))
    return ledger


def stratify(paired):
    strata = {}
    for key in ANNOTATIONS:
        groups = {'false': [], 'true': []} if key.startswith('has') else {}
        for row in paired:
            value = row['annotations'][key]
            value = 'unknown' if value is None else str(value).lower() if type(value) is bool else str(value)
            groups.setdefault(value, []).append(row)
        strata[key] = [{'value': value, 'maps': len(group), 'series': len({r['seriesKey'] for r in group}),
                        'metrics': {name: metrics(group, name) for name in VARIANTS}}
                       for value, group in sorted(groups.items())]
    return strata


def reduce_bundle(bundle, artifact):
    cohort, rows, features, labels = validate_bundle(bundle)
    counts = {key: cohort['counts'][key] for key in ('knownPossibleMaps', 'verifiedProDenominator')}
    if not cohort['denominatorComplete'] or counts['knownPossibleMaps'] > POLICY['budget']['maxTargetMaps'] or cohort['reasons']:
        return {'counts': counts, 'status': 'insufficient', 'reasons': ['INVENTORY_INCOMPLETE_OR_BUDGET_EXCEEDED'],
                'scoringPerformed': False, 'metrics': None, 'bootstrap': None, 'coverage': None, 'ledger': []}
    ledger = build_ledger(rows, features, labels, artifact)
    paired = [r for r in ledger if r['pairedEligible']]
    baseline = [r for r in ledger if r['predictions']['H0'] is not None]
    n, series = len(paired), len({r['seriesKey'] for r in paired})
    denominator = counts['verifiedProDenominator']
    coverage = n / denominator if denominator else None
    floors, criteria = POLICY['evaluation']['sampleFloors'], POLICY['evaluation']['criteria']
    wins = sum(r['label'] for r in paired)
    reasons = [reason for failed, reason in (
        (n < floors['developmentTestMaps'], 'MAPS_BELOW_50'),
        (series < floors['developmentTestSeries'], 'SERIES_BELOW_25'),
        (min(wins, n-wins) < floors['minEachLabelPerFittedOrScoredBlock'], 'LABELS_BELOW_10_EACH'),
        ((coverage or 0) < criteria['pairedCoverageMinimum'], 'COVERAGE_BELOW_0_80'),
        (any('PAIRED_PREDICTIONS_UNAVAILABLE' in r['reasons'] for r in ledger), 'PAIRED_PREDICTIONS_UNAVAILABLE')
    ) if failed]
    values = {name: metrics(paired, name) for name in VARIANTS}
    boot = bootstrap(paired, criteria['bootstrap'])
    failures = []
    if paired:
        h0, h1, h2 = (values[name] for name in ('H0', 'H1_cal', 'H2_cal'))
        failures = [reason for failed, reason in (
            (boot['deltas']['logLoss_H2_cal_minus_H1_cal']['upper'] >= 0, 'NO_SIGNIFICANT_LOGLOSS_GAIN_OVER_H1'),
            (h2['logLoss'] >= h0['logLoss'], 'LOGLOSS_NOT_BETTER_THAN_H0'),
            (h2['brier'] > h0['brier'], 'BRIER_WORSE_THAN_H0'),
            (h2['brier'] > h1['brier'], 'BRIER_WORSE_THAN_H1'),
            (h2['ece'] > .10, 'H2_ECE_ABOVE_0_10')
        ) if failed]
    return {'counts': {**counts, 'pairedMaps': n, 'pairedSeries': series, 'baselineMaps': len(baseline)},
            'status': 'insufficient' if reasons else 'negative' if failures else 'criteria_met',
            'scoringPerformed': bool(features), 'coverage': coverage, 'pairedMapIds': [r['matchId'] for r in paired],
            'metrics': values, 'bootstrap': boot, 'dataReasons': reasons, 'metricReasons': failures,
            'strata': stratify(paired), 'ledger': ledger, 'baselineDiagnosticOnly': metrics(baseline, 'H0'),
            'baselineBasis': 'available_prepared_bundle_features_only'}


if __name__ == '__main__':
    raise SystemExit('Для оценки используйте команду execute-run с резервом PostgreSQL.')
