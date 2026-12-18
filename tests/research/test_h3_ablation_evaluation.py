"""Only synthetic fixtures and pinned public aggregate invariants."""
import json
from pathlib import Path
import sys
import unittest

import numpy as np
from threadpoolctl import threadpool_limits

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import ablate_h3_inputs as exp


class ControlledAblation(unittest.TestCase):
    def setUp(self):
        self.plan = exp.read_pinned(exp.PLAN, exp.PLAN_SHA)
        self.policy = json.loads(Path('tools/research/player-hero-experiment-policy.json').read_bytes())
        self.windows = {w['name']: w for w in self.policy['windows']}
        self.groups = dict(train=[], validation=[])
        self.meta, self.r2 = {}, {}
        for i, league in enumerate(('11', '11', '22', '33')):
            name = 'train' if i < 3 else 'validation'
            mid, sid = str(i+1), str(league)
            start = f"2026-{'05' if i == 3 else '04'}-0{i+1}T10:00:00.000Z"
            series = json.dumps(['opendota', sid])
            cutoff = exp.micros(self.groups['train'][0]['startedAt'] if i == 1 else start)
            self.groups[name].append(dict(matchId=mid, seriesKey=series, window=name, startedAt=start,
                                          teamASide='dire', featureHistoryCutoffAtUs=cutoff,
                                          inputs=[0.] * 6, historyIds=[]))
            self.meta[mid] = dict(leagueId=league, completedAt=start.replace('10:', '11:'),
                                  seriesProvider='opendota', sourceSeriesId=sid)
            self.r2[mid] = dict(seriesKey=series, startedAt=start, nominalWindow=name, teamASide='dire',
                                pairedEligible=True, inputs=dict(eloLogit=0, observedHeroPracticeLog90Delta=0))
        self.plan['cohorts'] = {k: exp.base.cohort(v) for k, v in self.groups.items()}
        self.diag = dict(leagueOrder=['11', '22'], validationLeague='33',
                         trainSizes=[2], scoredSizes=[1], pooledMaps=1, pooledSeries=1)

    def verify(self):
        return exp.early_rows(self.groups, self.plan, self.r2, self.meta, self.windows)

    def test_expanding_leagues_and_only_one_validation(self):
        self.groups['train'].reverse()
        splits = exp.folds(self.verify(), self.meta, self.diag)
        self.assertEqual([(k, len(t), len(v)) for k, t, v in splits], [('22', 2, 1), ('33', 3, 1)])
        for _, earlier, later in splits:
            self.assertTrue({r['seriesKey'] for r in earlier}.isdisjoint(r['seriesKey'] for r in later))

    def test_no_late_or_calibration_and_no_missing_series_maps(self):
        for name in ('calibration', 'development_test', 'independent'):
            self.groups[name] = []
            with self.assertRaisesRegex(ValueError, 'Unexpected window'):
                self.verify()
            del self.groups[name]
        self.meta['8'] = dict(self.meta['1'])
        with self.assertRaisesRegex(ValueError, 'Incomplete series'):
            self.verify()

    def test_rejects_bad_pair_identity_self_history_and_own_series_cutoff(self):
        original = self.groups['train'][1]
        for change in (dict(teamASide='radiant'), dict(historyIds=['1']), dict(featureHistoryCutoffAtUs=0),
                       dict(inputs=[1.] * 6), dict(inputs=[0.] * 5), dict(inputs=[0.] * 5 + [False]),
                       dict(inputs=[0.] * 5 + [float('inf')]), dict(matchId='1'),
                       dict(startedAt=self.windows['train']['until'])):
            self.groups['train'][1] = dict(original, **change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.verify()

    def test_series_cannot_cross_windows(self):
        self.groups['validation'][0]['seriesKey'] = self.groups['train'][0]['seriesKey']
        with self.assertRaisesRegex(ValueError, 'Series boundary'):
            self.verify()

    def test_completion_must_precede_next_event_strictly(self):
        self.meta['2']['completedAt'] = self.groups['train'][2]['startedAt']
        with self.assertRaisesRegex(ValueError, 'overlaps'):
            exp.folds(self.verify(), self.meta, self.diag)

    def test_all_subsets_equal_when_added_columns_zero_and_no_fit_on_scored_labels(self):
        x = np.zeros((24, 6))
        x[:, 0] = np.tile([1., -1.], 12)
        y = (x[:, 0] > 0).astype(int)
        with threadpool_limits(limits=1):
            models = exp.fit_grid((x, y), (x, y), self.plan, self.policy)
            flipped = exp.fit_grid((x, y), (x, 1-y), self.plan, self.policy)
            self.assertEqual(list(models), [.01, .1, 1.])
            for c, group in models.items():
                self.assertEqual(len(group), 12)
                for key, (cols, model) in group.items():
                    self.assertEqual(model.C, c)
                    self.assertFalse(model.fit_intercept)
                    self.assertEqual(cols, [0, 1, *self.plan['extraColumns'][key]])
                    np.testing.assert_array_equal(model.coef_, flipped[c][key][1].coef_)
                    np.testing.assert_allclose(model.predict_proba(x[:, cols]), group['H2'][1].predict_proba(x[:, :2]))
            self.assertEqual(exp.parity(models, x, self.plan['featureOrder']), 36 * 49)

    def test_repeated_or_invalid_feature_indices_do_not_silently_refit(self):
        x = np.zeros((20, 6))
        train = (x, np.tile([0, 1], 10))
        for bad in ([2, 2], [1], [6]):
            plan = dict(self.plan, extraColumns=dict(bad=bad))
            with self.assertRaisesRegex(ValueError, 'subset'):
                exp.fit_grid(train, train, plan, self.policy)
        with self.assertRaisesRegex(ValueError, 'Insufficient'):
            exp.fit_grid((x, np.zeros(20)), train, self.plan, self.policy)

    def test_paired_contrast_rejects_reordered_maps_in_one_series(self):
        rows = [dict(seriesKey='1', label=1, matchId=str(i), league='2') for i in range(2)]
        with self.assertRaisesRegex(ValueError, 'Misaligned'):
            exp.regularization_check({1: rows, .1: rows[::-1]}, self.plan)

    def test_pinned_summary_reconciles_every_difference_and_has_no_raw_data(self):
        data = exp.read_pinned(exp.REPORT, 'a55ef93f2c5b247893095e6f024d8310acbe2ebb962d97471e359ae760b8a093')
        self.assertEqual(data['planSha256'], exp.PLAN_SHA)
        self.assertEqual(data['parity']['comparisons'], 67464)
        self.assertTrue(data['parity']['passed'])
        self.assertIsNone(data['selectedModel'])
        for key in ('calibration', 'lateScoring', 'deployable', 'independentTest', 'officialGateEvaluated'):
            self.assertIs(data[key], False)
        for key in ('teamAWon', 'matchId', 'coefficients', 'predictions', 'receiptId'):
            self.assertNotIn('"'+key+'"', json.dumps(data))
        for setting in data['matched']:
            for cohort, size, count in [('validation', 50, 21), ('rolling', 144, 67)]:
                result = setting[cohort]
                self.assertEqual((result['maps'], result['series']), (size, count))
                self.assertEqual(set(result['metrics']), set(self.plan['extraColumns']))
                for change in result['vsH2'] + result['returnToFull']:
                    a = result['metrics'][change['candidate']]
                    b = result['metrics'][change['reference']]
                    self.assertEqual(a['correct'] - b['correct'], change['corrected'] - change['lost'])
                    for k in ('logLoss', 'brier'):
                        self.assertAlmostEqual(a[k] - b[k], change[k]['delta'])
            parts = [(event['scored'], next(m for m in event['matched'] if m['C'] == setting['C']))
                     for event in data['rollingEvents']]
            self.assertEqual(sum(m['h3Correct'] for n, m in parts), setting['rolling']['metrics']['H3']['correct'])
            self.assertAlmostEqual(sum(n*m['logLossDelta']['H3'] for n, m in parts)/144,
                                   setting['rolling']['vsH2'][0]['logLoss']['delta'])
