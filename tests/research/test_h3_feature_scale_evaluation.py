"""Checks for the separate, train-only scale sensitivity diagnostic."""
import json
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import check_h3_feature_scale as exp


class ScaleSensitivity(unittest.TestCase):
    def setUp(self):
        self.x = np.array([[1., 2., .02, -.03, 5., .6], [3., 1., -.01, .01, 0., -.4]])

    def test_scale_matches_pooled_h2_energy_without_changing_h2_or_zero(self):
        original = self.x.copy()
        rms, factors = exp.scale_factors(self.x)
        scaled = self.x * factors
        np.testing.assert_array_equal(self.x, original)
        np.testing.assert_array_equal(scaled[:, :2], self.x[:, :2])
        np.testing.assert_allclose(rms**2, np.mean(self.x**2, axis=0))
        np.testing.assert_allclose(np.mean(scaled[:, 2:]**2, axis=0), np.mean(self.x[:, :2]**2))
        np.testing.assert_array_equal(exp.scale_factors(-self.x)[1], factors)
        self.assertEqual(scaled[1, 4], 0.)

    def test_only_training_sets_units_and_minutes_vs_seconds_cancel(self):
        observed = np.array([[2., 1., 0., 0., 97., 1.]])
        seconds = np.array([1., 1., 1., 1., 60., 1.])
        _, minutes_scale = exp.scale_factors(self.x)
        _, seconds_scale = exp.scale_factors(self.x * seconds)
        np.testing.assert_allclose(observed * minutes_scale, observed * seconds * seconds_scale)
        self.assertNotEqual(minutes_scale[4], exp.scale_factors(np.vstack([self.x, observed]))[1][4])

    def test_invalid_or_unidentified_units_block_scoring(self):
        for x in (self.x[:, :5], self.x[:0], self.x*0, np.full((2, 6), np.nan),
                  self.x * [1, 1, 0, 1, 1, 1]):
            with self.assertRaises(ValueError):
                exp.scale_factors(x)

    def test_raw_h2_guard_fails_before_interpretation(self):
        rows = [dict(seriesKey='1', label=True, predictions={'H2': dict(probability=.5, logit=0.)})]
        old = exp.base.summary(rows)
        old['metrics']['H2']['brier'] += .01
        with self.assertRaisesRegex(ValueError, 'drift'):
            exp.compare(rows, old, {})

    def test_no_selection_or_linkable_rows_and_all_h2_scores_match(self):
        report = exp.read_pinned(exp.REPORT, 'cf0ce382a33d6c6874da7b3086d590b87cfef4214981fb6e569497170640f7d0')
        source = exp.read_pinned(exp.experiment.REPORT, report['rawReportSha256'])
        self.assertEqual(report['planSha256'], exp.PLAN_SHA)
        self.assertEqual(report['parity'], source['parity'])
        self.assertIsNone(report['selectedModel'])
        for key in ('calibration', 'lateScoring', 'deployable', 'independentTest', 'officialGateEvaluated'):
            self.assertIs(report[key], False)
        for key in ('teamAWon', 'matchId', 'coefficients', 'predictions', 'receiptId'):
            self.assertNotIn('"'+key+'"', json.dumps(report))
        self.assertEqual([s['fittedMaps'] for s in report['scales']], [56, 65, 103, 146, 170, 200])
        for normalized, raw in zip(report['matched'], source['matched'], strict=True):
            self.assertEqual(normalized['C'], raw['C'])
            for block in ('rolling', 'validation'):
                t = normalized[block]
                self.assertEqual(t['H2'], raw[block]['metrics']['H2'])
                self.assertEqual(len(t['contrasts']), 11)
                h3 = t['contrasts']['H3']
                self.assertAlmostEqual(h3['logLossDelta'], t['fullVsH2']['logLoss']['delta'])
                self.assertEqual(h3['corrected']-h3['lost'], t['H3']['correct']-t['H2']['correct'])
