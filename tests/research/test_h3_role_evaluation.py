import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import evaluate_h3_role_practice as evaluation


class RoleEvaluation(unittest.TestCase):
    def setUp(self):
        self.plan = {'scope': 'synthetic', 'verifiedLabelsSha256ForLaterFit': 'labels',
                     'inputs': {'tools/research/player-hero-experiment-policy.json': 'policy'},
                     'maps': [{'matchId': str(i), 'seriesKey': 'series1', 'window': 'development_test',
                               'startedAt': '2026-01-02T00:00:00Z', 'inWholeSeriesComparison': i == 1,
                               'inputs': [0, 0, 0]} for i in (1, 2)],
                     'partitions': {'development_test': {'wholeSeriesComparisonMaps': 1, 'wholeObservedSeries': 1,
                                                        'plannedTargets': 2, 'h2Eligible': 2}},
                     'sampleFloors': {'developmentTestMaps': 1, 'developmentTestSeries': 1,
                                      'minEachLabelPerFittedOrScoredBlock': 0}}
        self.plan['maps'][1]['seriesKey'] = 'partial-series'
        self.models = {k: {'calibration': {'status': 'fitted'}} for k in evaluation.MODELS}

    def test_no_late_labels_on_calibration_or_parity_failure(self):
        with patch.object(evaluation, 'digest', return_value='fit'), patch.object(evaluation, 'read_pinned') as read:
            with patch.object(evaluation, 'check_parity', return_value={'passed': False}):
                self.assertEqual(evaluation.evaluate(self.plan, self.models, {}, False)['reason'], 'parity')
            self.models['H2']['calibration']['status'] = 'insufficient'
            self.assertEqual(evaluation.evaluate(self.plan, self.models, {}, False)['reason'], 'fit_or_calibration')
            read.assert_not_called()

    def test_save_predictions_before_outcomes_and_use_original_denominator(self):
        events = []
        def save(path, data, verify):
            self.assertEqual(path, evaluation.PREDICTIONS)
            self.assertEqual([r['matchId'] for r in data['rows']], ['1'])
            events.append('predictions')

        def read(path, sha):
            if path == evaluation.LABELS:
                events.append('outcomes')
                return {'basis': 'verified_original_professional_map_receipts_canonical_A_B',
                        'rows': [{'matchId': '1', 'teamAWon': True, 'receiptId': '7',
                                  'completedAt': '2026-01-02T01:00:00Z', 'verifiedAt': '2026-01-05T00:00:00Z',
                                  'sourceEvidence': {'receiptId': '7', 'receiptFetchedAt': '2026-01-03T00:00:00Z'}}]}
            return {'windows': [{'name': 'development_test', 'from': '2026-01-01T00:00:00Z',
                                 'until': '2026-02-01T00:00:00Z'}]}

        with patch.object(evaluation, 'digest', return_value='digest'), patch.object(evaluation, 'snapshot', save), \
             patch.object(evaluation, 'read_pinned', read), patch.object(evaluation, 'check_parity', return_value={'passed': True}), \
             patch.object(evaluation, 'probabilities', return_value=np.array([[.4, .4, .6, .6]])):
            report = evaluation.evaluate(self.plan, self.models, {}, False)
        self.assertEqual(events, ['predictions', 'outcomes'])
        self.assertEqual(report['counts']['coverage'], .5)
        self.assertEqual(report['decision'], 'insufficient')

    def test_reject_duplicate_or_missing_registered_map(self):
        self.plan['maps'][1].update(matchId='1', inWholeSeriesComparison=True)
        with self.assertRaises(ValueError):
            evaluation.late_cohort(self.plan)
