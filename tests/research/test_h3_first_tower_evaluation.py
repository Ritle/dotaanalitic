import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import evaluate_h3_first_tower as evaluation


class FirstTowerEvaluation(unittest.TestCase):
    def setUp(self):
        self.models = {name: {'calibration': {'status': 'fitted'}} for name in evaluation.MODELS}
        self.plan = {'scope': 'synthetic', 'verifiedLabelsSha256ForLaterFit': 'labels',
                     'windows': [{'name': 'development_test', 'from': '2026-02-01T00:00:00Z',
                                  'until': '2026-03-01T00:00:00Z'}],
                     'evaluation': {'bootstrap': {'replicates': 20, 'seed': 42}},
                     'sampleFloors': {'developmentTestMaps': 1, 'developmentTestSeries': 1,
                                      'minEachLabelPerFittedOrScoredBlock': 1},
                     'partitions': {'development_test': {'wholeSeriesComparisonMaps': 2,
                                                         'wholeObservedSeries': 1, 'plannedTargets': 2}},
                     'maps': [dict(matchId=str(i), seriesKey='s', startedAt='2026-02-10T10:00:00Z',
                                   window='development_test', inWholeSeriesComparison=True, inputs=[0, 0, tempo],
                                   historyCountsAB=[0, 1, 2, 3, 4]*2) for i, tempo in enumerate([.1, -.2], 1)]}

    def test_failed_parity_or_calibration_blocks_late_scoring(self):
        with patch.object(evaluation, 'digest', return_value='sha'), patch.object(evaluation, 'read_pinned') as read, \
                patch.object(evaluation, 'parity', return_value={'passed': False}):
            self.assertEqual(evaluation.evaluate(self.plan, self.models, {}, False)['reason'], 'parity')
            self.models[evaluation.MODELS[1]]['calibration']['status'] = 'insufficient'
            self.assertEqual(evaluation.evaluate(self.plan, self.models, {}, False)['reason'], 'fit_or_calibration')
            read.assert_not_called()

    def test_late_series_cannot_supply_a_training_map(self):
        early = dict(matchId='9', window='train', seriesKey='s', inWholeSeriesComparison=True)
        settings = {'models': evaluation.MODELS}
        plan = self.plan | {'maps': [early, *self.plan['maps']], 'fit': settings, 'calibration': settings,
                            'featureOrder': evaluation.ORDER + [evaluation.FEATURE], 'baselineFeatureCount': 2}
        ref = {'directory': 'fixture', 'artifacts': {'fit-input.json': 'early'}}
        with patch.object(evaluation, 'read_pinned', side_effect=[ref, {'syntheticOnly': False, 'labelsSha256': 'labels'}]), \
                patch.object(evaluation, 'validate_input', return_value={'train': [early]}), \
                patch.object(evaluation, 'fit_candidate') as optimize:
            with self.assertRaisesRegex(ValueError, 'overlaps fitting windows'):
                evaluation.fit(plan, False)
            optimize.assert_not_called()

    def test_late_outcomes_join_after_freeze_and_both_flips_count(self):
        saved = []
        def save(path, payload, verify):
            self.assertEqual(path, evaluation.PREDICTIONS)
            saved.extend(r['matchId'] for r in payload['rows'])

        def labels(path, sha):
            self.assertEqual((path, sha), (evaluation.LABELS, 'labels'))
            self.assertEqual(saved, ['1', '2'])
            return {'basis': 'verified_original_professional_map_receipts_canonical_A_B',
                    'rows': [dict(matchId=mid, receiptId=mid, completedAt='2026-02-10T11:00:00Z',
                                  teamAWon=mid == '2', verifiedAt='2026-02-10T13:00:00Z',
                                  sourceEvidence=dict(receiptId=mid, receiptFetchedAt='2026-02-10T12:00:00Z'))
                             for mid in saved]}

        scores = np.array([[.51, .51, .49, .49], [.49, .49, .51, .51]])
        with patch.object(evaluation, 'digest', return_value='sha'), patch.object(evaluation, 'snapshot', save), \
                patch.object(evaluation, 'read_pinned', labels), patch.object(evaluation, 'parity', return_value={'passed': True}), \
                patch.object(evaluation, 'probabilities', return_value=scores):
            report = evaluation.evaluate(self.plan, self.models, {}, False)
        self.assertEqual(report['favoriteChanges'], {'maps': 2, 'augmentedCorrect': 2})
        self.assertEqual(report['metrics']['baselineCal']['correct'], 0)
        self.assertEqual(report['metrics']['augmentedCal']['correct'], 2)
        self.assertFalse(report['independentTest'] or report['deployable'])
