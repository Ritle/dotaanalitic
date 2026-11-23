import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import evaluate_h3_core_economy as evaluation


class CoreEconomyEvaluation(unittest.TestCase):
    def setUp(self):
        self.models = {name: {'calibration': {'status': 'fitted'}} for name in evaluation.MODELS}
        self.plan = {'scope': 'synthetic', 'verifiedLabelsSha256ForLaterFit': 'labels',
                     'inputs': {evaluation.COHORT.as_posix(): 'parent'}, 'sampleFloors': {
                         'developmentTestMaps': 1, 'developmentTestSeries': 1, 'minEachLabelPerFittedOrScoredBlock': 0},
                     'evaluation': {'bootstrap': {'replicates': 20, 'seed': 42}},
                     'partitions': {'development_test': {
                         'wholeSeriesComparisonMaps': 2, 'wholeObservedSeries': 1, 'plannedTargets': 2}},
                     'maps': [dict(matchId=str(i), window='development_test', startedAt='2026-02-10T10:00:00Z',
                                   seriesKey='s', inWholeSeriesComparison=True, inputs=[0, 0, 0, 0],
                                   goldN=counts, xpN=counts) for i, counts in enumerate(([4, 0], [0, 0]), 1)]}

    def test_no_outcome_read_on_parity_or_calibration_failure(self):
        with patch.object(evaluation, 'digest', return_value='fit'), patch.object(evaluation, 'read_pinned') as read, \
                patch.object(evaluation, 'parity', return_value={'passed': False}):
            self.assertEqual(evaluation.evaluate(self.plan, self.models, {}, False)['reason'], 'parity')
            self.models[evaluation.MODELS[1]]['calibration']['status'] = 'insufficient'
            self.assertEqual(evaluation.evaluate(self.plan, self.models, {}, False)['reason'], 'fit_or_calibration')
            read.assert_not_called()

    def test_fitting_rejects_an_early_map_from_a_late_series(self):
        early = dict(matchId='9', window='train', seriesKey='s', inWholeSeriesComparison=True)
        settings = {'models': evaluation.MODELS}
        plan = self.plan | {'maps': self.plan['maps'] + [early], 'fit': settings, 'calibration': settings,
                            'baselineFeatureCount': 2, 'featureOrder': evaluation.ORDER + evaluation.FEATURES}
        reference = {'directory': 'fixture', 'artifacts': {'fit-input.json': 'early'}}
        source = {'syntheticOnly': False, 'labelsSha256': 'labels'}
        with patch.object(evaluation, 'read_pinned', side_effect=[reference, source]), \
                patch.object(evaluation, 'validate_input', return_value={'train': [early]}), \
                patch.object(evaluation, 'fit_candidate') as fit_candidate:
            with self.assertRaisesRegex(ValueError, 'overlaps fitting windows'):
                evaluation.fit(plan, False)
            fit_candidate.assert_not_called()

    def test_both_missing_history_cases_scored_before_outcome_and_equal_loss_fails_gate(self):
        saved = []
        def save(path, payload, verify):
            self.assertEqual(path, evaluation.PREDICTIONS)
            saved.extend(r['matchId'] for r in payload['rows'])

        def read(path, sha):
            if path == evaluation.COHORT:
                return {'inputs': {'tools/research/player-hero-experiment-policy.json': 'policy'}}
            if path == evaluation.POLICY_PATH:
                return {'windows': [{'name': 'development_test', 'from': '2026-02-01T00:00:00Z',
                                     'until': '2026-03-01T00:00:00Z'}]}
            self.assertEqual((path, sha), (evaluation.LABELS, 'labels'))
            self.assertEqual(saved, ['1', '2'])
            return {'basis': 'verified_original_professional_map_receipts_canonical_A_B',
                    'rows': [dict(matchId=mid, receiptId=mid, completedAt='2026-02-10T11:00:00Z',
                                  teamAWon=mid == '1', verifiedAt='2026-02-11T00:00:00Z',
                                  sourceEvidence=dict(receiptId=mid, receiptFetchedAt='2026-02-10T12:00:00Z'))
                             for mid in saved]}

        with patch.object(evaluation, 'digest', return_value='sha'), patch.object(evaluation, 'snapshot', save), \
                patch.object(evaluation, 'read_pinned', read), patch.object(evaluation, 'parity', return_value={'passed': True}), \
                patch.object(evaluation, 'probabilities', return_value=np.full((2, 4), .5)):
            report = evaluation.evaluate(self.plan, self.models, {}, False)
        self.assertEqual(report['counts']['coverage'], 1)
        self.assertEqual(report['decision'], 'no_positive_development_signal')
        self.assertEqual(report['pairedDifferences']['logLoss']['upper'], 0)
        self.assertFalse(report['deployable'])
