import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import evaluate_h3_kill_rate as evaluation
from freeze_h3_first_tower import PLAN as TOWER_PLAN


class KillRateEvaluation(unittest.TestCase):
    def test_checkout_preserves_original_reference_bytes(self):
        self.assertEqual(evaluation.digest(evaluation.REFERENCE), evaluation.REFERENCE_SHA)

    def test_development_only_before_opening_fit_inputs(self):
        plan = dict(format='h3-kill-rate-comparison-plan-v1', scope='retrospective_exposed_development_only',
                    independentTest=True, deployable=False)
        with patch.object(evaluation, 'read_pinned') as read:
            with self.assertRaisesRegex(ValueError, 'development-only'):
                evaluation.fit(plan, False)
            read.assert_not_called()

    def test_calibration_and_parity_before_outcomes(self):
        plan = dict(scope='retrospective_exposed_development_only')
        models = {name: {'calibration': {'status': 'fitted'}} for name in evaluation.MODELS}
        with patch.object(evaluation, 'read_pinned') as read, patch.object(evaluation, 'digest'), \
                patch.object(evaluation, 'parity', return_value={'passed': False}):
            self.assertEqual(evaluation.evaluate(plan, models, {}, False)['reason'], 'parity')
            models[evaluation.MODELS[1]]['calibration']['status'] = 'insufficient'
            self.assertEqual(evaluation.evaluate(plan, models, {}, False)['reason'], 'fit_or_calibration')
            read.assert_not_called()

    def test_frozen_series_and_baseline_match_previous_paired_experiment(self):
        previous = json.loads(TOWER_PLAN.with_name('s3-04-h3-first-tower-predictions.json').read_bytes())
        current = json.loads(evaluation.PREDICTIONS.read_bytes())
        def baseline(snapshot):
            return [(r['matchId'], r['seriesKey'], r['startedAt'], r['scores']['baselineRaw'], r['scores']['baselineCal'])
                    for r in snapshot['rows']]
        self.assertEqual(baseline(current), baseline(previous))
        result = json.loads(evaluation.RESULT.read_bytes())
        self.assertEqual(result['fitSha256'], evaluation.digest(evaluation.FIT))
        self.assertEqual(result['predictionSha256'], evaluation.digest(evaluation.PREDICTIONS))
        self.assertEqual(result['decision'], 'no_positive_development_signal')
        self.assertFalse(result['independentTest'] or result['deployable'])
