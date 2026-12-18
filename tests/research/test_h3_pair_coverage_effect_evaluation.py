"""Synthetic edge cases and aggregate consistency checks. No external data or services."""
import json
from pathlib import Path
import subprocess
import sys
import unittest

import numpy as np
from threadpoolctl import threadpool_limits

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import evaluate_h3_pair_coverage as exp


class CoverageEffect(unittest.TestCase):
    def setUp(self):
        self.coverage = dict(alliesA=1, alliesB=8, enemies=5)

    def test_sides_weighted_before_difference_even_if_means_identical(self):
        adjusted = exp.adjusted([.2, .2, -.1], self.coverage)
        np.testing.assert_allclose(adjusted, [-.14, -.02])
        swapped = exp.adjusted([.2, .2, .1], dict(alliesA=8, alliesB=1, enemies=5))
        np.testing.assert_allclose(swapped, -np.array(adjusted))

    def test_complete_pairs_leave_means_unchanged(self):
        actual = exp.adjusted([.1, -.2, -.03], dict(alliesA=10, alliesB=10, enemies=25))
        np.testing.assert_allclose(actual, [.3, -.03])

    def test_unknown_stays_null_even_when_other_side_observed(self):
        self.assertEqual(exp.adjusted([None, 0, None], dict(alliesA=0, alliesB=4, enemies=0)), [None, None])
        self.assertEqual(exp.weight(0., 1, 25), 0.)
        for mean, count in [(0, 0), (None, 1), (.1, True), (.1, 11), (.1, -1), (.1, 1.5),
                            (True, 1), (float('nan'), 1)]:
            with self.subTest(mean=mean, count=count), self.assertRaises(ValueError):
                exp.weight(mean, count, 10)

    def test_no_partial_cohorts_and_projection_must_agree_in_both_languages(self):
        row = dict(matchId='7', inputs=[0, 0, 0, -.1], historyCoverage=self.coverage)
        part = dict(matchId='7', means=[.2, .2, -.1], adjusted=[-.14, -.02])
        values = exp.attach([row], dict(rows=[part]))
        np.testing.assert_allclose(values['7'], [-.14, -.02])
        for bad in ([], [part, part], [dict(part, matchId='8')], [dict(part, means=[.1, .2, -.1])],
                    [dict(part, adjusted=[0, 0])]):
            with self.assertRaises(ValueError):
                exp.attach([row], dict(rows=bad))
        with self.assertRaisesRegex(ValueError, 'Unobserved'):
            exp.attach([dict(row, historyCoverage=dict(self.coverage, alliesA=0))],
                       dict(rows=[dict(part, means=[None, .2, -.1])]))

    def test_variant_does_not_change_base_tempo_kills_or_unselected_block(self):
        original = np.array([[.4, .5, .6, .7, .8, .9]])
        replacement = np.array([[.2, .3]])
        for key, expected in [('H2', [.6, .7]), ('H3', [.6, .7]), ('ally', [.2, .7]),
                              ('enemy', [.6, .3]), ('both', [.2, .3])]:
            result = exp.variant(original, replacement, key)
            np.testing.assert_array_equal(result[0], [.4, .5, *expected, .8, .9])
        np.testing.assert_array_equal(original[0], [.4, .5, .6, .7, .8, .9])

    def test_ts_repeated_games_count_each_distinct_pair_once(self):
        heroes = [dict(heroId=i, side='radiant' if i < 6 else 'dire', kills=1) for i in range(1, 11)]
        history = {i: dict(matchId=i, minutes=30, heroes=heroes, radiantWin=i == '1') for i in ('1', '2')}
        t = dict(matchId='3', teams=[list(range(1, 6)), list(range(6, 11))], expected=[0] * 4,
                 coverage=dict(alliesA=10, alliesB=10, enemies=25, heroes=10, heroesWithKills=10),
                 historyIds=list(history))

        def node(target):
            return subprocess.run(['node', '--experimental-strip-types', str(exp.BRIDGE)], timeout=30, text=True,
                                  input=json.dumps(dict(mode='project', targets=[target], history=history)),
                                  capture_output=True)

        matched = node(t)
        self.assertEqual(matched.returncode, 0, matched.stderr)
        self.assertEqual(json.loads(matched.stdout)[0]['adjusted'], [0, 0])
        for bad in (dict(t, historyIds=['1', '1']), dict(t, matchId='2'), dict(t, expected=[1]*4),
                    dict(t, teams=[t['teams'][0]]*2), dict(t, coverage=dict(t['coverage'], enemies=50))):
            self.assertNotEqual(node(bad).returncode, 0)

    def test_equal_coverage_both_variants_agree_and_swap_on_synthetic_training(self):
        plan = exp.read_pinned(exp.PLAN, exp.PLAN_SHA)
        plan['logLossClip'] = 1e-15
        policy = json.loads(Path('tools/research/player-hero-experiment-policy.json').read_bytes())
        rng = np.random.default_rng(42)
        rows = [dict(matchId=str(i), seriesKey=str(i//2), inputs=rng.normal(size=6).tolist()) for i in range(28)]
        changes = {r['matchId']: r['inputs'][2:4] for r in rows}
        outcomes = {r['matchId']: int(r['matchId']) % 2 for r in rows}
        meta = {r['matchId']: dict(leagueId='13') for r in rows}
        with threadpool_limits(limits=1):
            trials, checked = exp.run_fold(rows[:24], rows[24:], outcomes, changes, meta, policy, plan)
        self.assertEqual(len(trials), 6)
        self.assertEqual(checked, 30*9)
        for group in trials.values():
            for row in group:
                for k in ('ally', 'enemy', 'both'):
                    self.assertEqual(row['predictions']['H3'], row['predictions'][k])

    def test_locked_controls_and_paired_differences(self):
        report = exp.read_pinned(exp.REPORT, '9f4074546f736d01ce39e15c075583d44a163eb8819800abaa97ef548ba88dd2')
        spec = exp.read_pinned(exp.PLAN, exp.PLAN_SHA)
        _, controls = exp.references(spec)
        self.assertEqual(report['planSha256'], exp.PLAN_SHA)
        self.assertEqual((report['historyMaps'], report['scopedHistoryMaps']), (182, 8))
        self.assertEqual(report['parity']['inputMaps'], 250)
        self.assertEqual(report['parity']['probabilityChecks'], 11820)
        self.assertEqual(len(report['matched']), 6)
        self.assertIsNone(report['selectedModel'])
        for key in ('calibration', 'lateScoring', 'deployable', 'independentTest', 'officialGateEvaluated'):
            self.assertIs(report[key], False)
        for key in ('matchId', 'playerId', 'teamAWon', 'coefficients', 'predictions', 'historyIds'):
            self.assertNotIn('"'+key+'"', json.dumps(report))
        for setting in report['matched']:
            key = setting['mode'], setting['C']
            for block, maps, count in [('validation', 50, 21), ('rolling', 144, 67)]:
                result = setting[block]
                self.assertEqual((result['maps'], result['series']), (maps, count))
                original = controls[key][block]
                for name in ('H2', 'H3'):
                    for k, v in original.get('metrics', original)[name].items():
                        self.assertAlmostEqual(result['metrics'][name][k], v, places=12)
                for change in result['differences']:
                    a = result['metrics'][change['candidate']]
                    b = result['metrics'][change['reference']]
                    self.assertEqual(a['correct'] - b['correct'], change['corrected'] - change['lost'])
                    for loss in ('brier', 'logLoss'):
                        self.assertAlmostEqual(a[loss] - b[loss], change[loss]['delta'])
            combined = sum(e['maps'] * next(v['bothVsH3'] for v in e['pairedLossDelta']
                           if (v['mode'], v['C']) == key) for e in report['rollingEvents'])/144
            self.assertAlmostEqual(combined, setting['rolling']['differences'][2]['logLoss']['delta'])
