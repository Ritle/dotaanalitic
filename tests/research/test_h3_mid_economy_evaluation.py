import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import evaluate_h3_mid_economy as evaluation


class MidEconomyEvaluation(unittest.TestCase):
    def setUp(self):
        self.plan = {'scope': 'synthetic', 'maps': [
            dict(matchId='1', seriesKey='s', startedAt='2026-02-02T00:00:00Z', inputs=[0, 0, 0, 0],
                 window='development_test', inWholeSeriesComparison=True)],
            'partitions': {'development_test': dict(wholeSeriesComparisonMaps=1, wholeObservedSeries=1, plannedTargets=2)},
            'inputs': {evaluation.COHORT.as_posix(): 'parent'}, 'verifiedLabelsSha256ForLaterFit': 'labels',
            'sampleFloors': dict(developmentTestMaps=1, developmentTestSeries=1, minEachLabelPerFittedOrScoredBlock=0)}
        self.models = {name: {'calibration': {'status': 'fitted'}} for name in evaluation.MODELS}
        self.window = dict(name='development_test', **{'from': '2026-02-01T00:00:00Z', 'until': '2026-03-01T00:00:00Z'})
        self.label = dict(matchId='1', receiptId='receipt', teamAWon=True, completedAt='2026-02-02T00:30:00Z',
                          verifiedAt='2026-02-03T00:00:00Z',
                          sourceEvidence=dict(receiptId='receipt', receiptFetchedAt='2026-02-03T00:00:00Z'))
        self.labels = dict(basis='verified_original_professional_map_receipts_canonical_A_B', rows=[self.label])

    def test_no_late_data_before_calibration_and_parity(self):
        with patch.object(evaluation, 'digest', return_value='fit'), patch.object(evaluation, 'read_pinned') as read:
            with patch.object(evaluation, 'parity', return_value={'passed': False}):
                self.assertEqual(evaluation.evaluate(self.plan, self.models, {}, False)['reason'], 'parity')
            self.models['H2_with_mid_economy']['calibration']['status'] = 'insufficient'
            self.assertEqual(evaluation.evaluate(self.plan, self.models, {}, False)['reason'], 'fit_or_calibration')
            read.assert_not_called()

    def test_history_missing_map_saved_before_outcome_and_coverage_uses_all_targets(self):
        events = []
        def save(path, data, verify):
            self.assertEqual(path, evaluation.PREDICTIONS)
            self.assertEqual([r['matchId'] for r in data['rows']], ['1'])
            events.append('predictions')

        def read(path, sha):
            if path == evaluation.LABELS:
                events.append('outcomes')
                return self.labels
            if path == evaluation.COHORT:
                return {'inputs': {'tools/research/player-hero-experiment-policy.json': 'policy'}}
            return {'windows': [self.window]}

        with patch.object(evaluation, 'digest', return_value='fit'), patch.object(evaluation, 'snapshot', save), \
             patch.object(evaluation, 'read_pinned', read), patch.object(evaluation, 'parity', return_value={'passed': True}), \
             patch.object(evaluation, 'probabilities', return_value=np.array([[.6, .6, .6, .6]])):
            result = evaluation.evaluate(self.plan, self.models, {}, False)
        self.assertEqual(events, ['predictions', 'outcomes'])
        self.assertEqual(result['counts']['coverage'], .5)
        self.assertEqual(result['reason'], 'coverage_or_sample_floor')

    def test_reject_same_instant_outcome_or_wrong_receipt(self):
        row = self.plan['maps'][0] | {'scores': {}}
        for label in (self.label | {'completedAt': row['startedAt']}, self.label | {'receiptId': 'different'}):
            with self.assertRaises(ValueError):
                evaluation.score_rows([row], self.labels | {'rows': [label]}, self.window)
