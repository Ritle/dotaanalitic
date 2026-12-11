import json
import unittest

from test_conditional_future_evaluate import fixture
from conditional_future_evaluate import evaluate
from dl31_assessment_metrics import reduce_bundle


def coverage_fixture(denominator):
    """Keep predictions and labels fixed, changing only excluded whole series."""
    data = fixture(denominator)
    bundle = data['bundle']
    cohort = bundle['cohort']
    paired = 80
    for row in cohort['rows'][paired:]:
        row['pairedEligible'] = False
        row['reasons'] = ['SERIES_EXCLUDED_BY_EXPOSURE']
    if denominator % 2:
        # A three-map excluded series supplies the odd denominator without splitting a series.
        cohort['rows'][-1]['seriesKey'] = cohort['rows'][-2]['seriesKey']
    cohort['pairedMapIds'] = [row['matchId'] for row in cohort['rows'][:paired]]
    cohort['counts'].update(pairedMaps=paired, pairedSeries=paired // 2)
    for name in ('features', 'labels'):
        bundle[name]['rows'] = bundle[name]['rows'][:paired]
    return data


class DreamLeague31MetricTests(unittest.TestCase):
    def test_outcome_floor_alone_blocks_a_positive_signal_at_full_coverage(self):
        for rare_outcome in (True, False):
            data = fixture(60)
            bundle = data['bundle']
            rare_indices = set(range(0, 18, 2))
            boundary = 18
            for index, (feature, label) in enumerate(zip(bundle['features']['rows'], bundle['labels']['rows'])):
                # Deliberately separable synthetic signal. The boundary map stays at 50% in both runs.
                has_rare_signal = index in rare_indices
                sign = 0 if index == boundary else (1 if has_rare_signal == rare_outcome else -1)
                elo, hero = sign * .2, sign * 5
                feature['inputs'] = {'eloLogit': elo, 'observedHeroPracticeLog90Delta': hero}
                feature['encoded'] = {'H0': [elo], 'H1': [elo], 'H2': [elo, hero]}
                label['teamAWon'] = rare_outcome if has_rare_signal else not rare_outcome

            predictions = None
            for rare_count, expected, reasons in (
                (9, 'insufficient', ['LABELS_BELOW_10_EACH']),
                (10, 'criteria_met', []),
            ):
                with self.subTest(rare_outcome=rare_outcome, rare_count=rare_count):
                    bundle['labels']['rows'][boundary]['teamAWon'] = rare_outcome if rare_count == 10 else not rare_outcome
                    result = reduce_bundle(bundle, data['artifact'])
                    self.assertEqual(result['counts']['pairedMaps'], 60)
                    self.assertEqual(result['counts']['pairedSeries'], 30)
                    self.assertEqual(result['counts']['verifiedProDenominator'], 60)
                    self.assertEqual(result['coverage'], 1)
                    self.assertTrue(result['scoringPerformed'])
                    self.assertEqual(sum(row['label'] == rare_outcome for row in result['ledger']), rare_count)
                    self.assertEqual(result['status'], expected)
                    self.assertEqual(result['dataReasons'], reasons)
                    self.assertEqual(result['metricReasons'], [])
                    current = [row['predictions'] for row in result['ledger']]
                    if predictions is None:
                        predictions = current
                    else:
                        self.assertEqual(current, predictions)

    def test_series_floor_alone_blocks_a_positive_signal_at_full_coverage(self):
        baseline = None
        # Same 60 maps, inputs and labels. Only the grouping into complete BO2s and BO3s changes.
        for lengths, expected, reasons in (
            ([3] * 12 + [2] * 12, 'insufficient', ['SERIES_BELOW_25']),
            ([3] * 10 + [2] * 15, 'criteria_met', []),
        ):
            with self.subTest(series=len(lengths)):
                data = fixture(60)
                bundle = data['bundle']
                series_keys = [json.dumps(['opendota', str(number)], separators=(',', ':'))
                               for number, length in enumerate(lengths, 1) for _ in range(length)]
                self.assertEqual(len(series_keys), 60)
                for block in bundle.values():
                    for row, key in zip(block['rows'], series_keys):
                        row['seriesKey'] = key
                bundle['cohort']['counts']['pairedSeries'] = len(lengths)

                result = reduce_bundle(bundle, data['artifact'])
                self.assertEqual(result['counts']['pairedMaps'], 60)
                self.assertEqual(result['counts']['verifiedProDenominator'], 60)
                self.assertEqual(result['counts']['pairedSeries'], len(lengths))
                self.assertEqual(result['coverage'], 1)
                self.assertTrue(result['scoringPerformed'])
                self.assertEqual(result['status'], expected)
                self.assertEqual(result['dataReasons'], reasons)
                self.assertEqual(result['metricReasons'], [])
                for values in result['metrics'].values():
                    self.assertEqual(values['series'], len(lengths))
                metrics = {variant: {key: value for key, value in values.items() if key != 'series'}
                           for variant, values in result['metrics'].items()}
                if baseline is None:
                    baseline = metrics
                else:
                    self.assertEqual(metrics, baseline)

    def test_paired_coverage_blocks_a_positive_signal_even_when_all_metrics_pass(self):
        baseline = None
        for denominator, expected in ((160, 'insufficient'), (101, 'insufficient'),
                                      (100, 'criteria_met'), (98, 'criteria_met')):
            with self.subTest(denominator=denominator):
                data = coverage_fixture(denominator)
                result = reduce_bundle(data['bundle'], data['artifact'])
                self.assertEqual(result['counts']['verifiedProDenominator'], denominator)
                self.assertEqual(result['counts']['pairedMaps'], 80)
                self.assertEqual(result['counts']['pairedSeries'], 40)
                self.assertEqual(result['coverage'], 80 / denominator)
                self.assertEqual(result['status'], expected)
                self.assertEqual(result['dataReasons'],
                                 ['COVERAGE_BELOW_0_80'] if denominator > 100 else [])
                self.assertEqual(result['metricReasons'], [])
                metrics = (result['metrics'], result['bootstrap'])
                if baseline is None:
                    baseline = metrics
                else:
                    self.assertEqual(metrics, baseline)
        control = evaluate(coverage_fixture(100))
        self.assertEqual(control['status'], 'positive_synthetic_only')
        self.assertFalse(control['releaseGatePassed'])
        self.assertFalse(control['activationAllowed'])
        self.assertFalse(control['deployable'])

    def test_complete_reduction_matches_frozen_synthetic_reference(self):
        for case in ('positive', 'negative', 'empty', 'incomplete', 'missing_calibrator'):
            with self.subTest(case=case):
                data = fixture(0 if case == 'empty' else 50)
                if case == 'negative':
                    data['artifact']['models']['H2']['coefficients'] = [1, -1]
                if case == 'incomplete':
                    data['bundle']['cohort']['denominatorComplete'] = False
                if case == 'missing_calibrator':
                    data['artifact']['models']['H2']['calibration'] = {'status': 'insufficient'}
                reference = evaluate(data)
                numbers = reduce_bundle(data['bundle'], data['artifact'])
                for key in ('format', 'syntheticOnly', 'basis', 'sourceLedger', 'independentTestCompleted',
                            'trainingPerformed', 'calibrationFittingPerformed', 'releaseGatePassed',
                            'activationAllowed', 'deployable'):
                    reference.pop(key)
                if reference['status'] == 'positive_synthetic_only':
                    reference['status'] = 'criteria_met'
                self.assertEqual(numbers, reference)
