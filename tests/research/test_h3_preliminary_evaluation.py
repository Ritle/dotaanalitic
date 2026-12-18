"""Synthetic fixtures for the diagnostic, never part of its development cohorts."""
import json
from pathlib import Path
import sys
import unittest

import numpy as np
from threadpoolctl import threadpool_limits

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
import compare_h3_preliminary as exp


class PreliminaryComparisonTest(unittest.TestCase):
    def setUp(self):
        self.plan = exp.read_pinned(exp.PLAN, exp.PLAN_SHA)
        self.policy = json.loads(Path('tools/research/player-hero-experiment-policy.json').read_bytes())
        self.windows = {w['name']: w for w in self.policy['windows']}
        self.groups, self.r2 = {}, {}
        for i, name in enumerate(('train', 'validation', 'calibration', exp.LATE)):
            series = json.dumps(['opendota', str(i + 1)])
            start = self.windows[name]['from']
            mid = str(i + 1)
            row = dict(matchId=mid, seriesKey=series, window=name, startedAt=start, teamASide='dire',
                       inputs=[0.] * 14, featureHistoryCutoffAtUs=str(exp.micros(start)), historyIds=[])
            self.groups[name] = [row]
            if name != 'calibration':
                self.r2[mid] = dict(seriesKey=series, nominalWindow=name, startedAt=start, teamASide='dire',
                                    pairedEligible=True, inputs=dict(eloLogit=0, observedHeroPracticeLog90Delta=0))
                self.plan['cohorts'][name] = exp.cohort([row])
        self.plan['calibration']['inventory'] = 1
        self.plan['excludedLateSeriesWithoutFullR2'] = ['5']
        for mid in ('5', '6'):
            row = dict(self.groups[exp.LATE][0], matchId=mid, seriesKey='["opendota", "5"]')
            self.groups[exp.LATE].append(row)
        self.r2['5'] = dict(self.r2['4'], seriesKey='["opendota", "5"]')

    def select(self):
        return exp.select_groups(self.groups, self.r2, self.plan, self.windows)

    def test_partial_series_excluded_even_for_its_present_maps_and_no_calibration(self):
        selected = self.select()
        self.assertEqual(list(selected), ['train', 'validation', exp.LATE])
        self.assertEqual([r['matchId'] for r in selected[exp.LATE]], ['4'])
        del self.r2['4']
        with self.assertRaisesRegex(ValueError, 'exclusions'):
            self.select()

    def test_switching_series_across_windows_or_duplicate_map_rejected_before_filter(self):
        row = self.groups[exp.LATE][-1]
        for field, value in [('seriesKey', '["opendota","3"]'), ('matchId', '2'),
                             ('seriesKey', '["opendota","1120991"]')]:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'Duplicate'):
                original = row[field]
                try:
                    row[field] = value
                    self.select()
                finally:
                    row[field] = original

    def test_fail_closed_on_drift_own_history_missing_fields_and_equal_upper_cutoff(self):
        row = self.groups['train'][0]
        for key, value in [('teamASide', 'radiant'), ('inputs', [0.] * 13), ('inputs', [0.] * 13 + [True]),
                           ('inputs', [0.] * 13 + [float('nan')]), ('inputs', [2.] + [0.] * 13),
                           ('startedAt', self.windows['train']['until']), ('historyIds', ['1']),
                           ('featureHistoryCutoffAtUs', str(int(row['featureHistoryCutoffAtUs']) + 1))]:
            self.groups['train'][0] = dict(row, **{key: value})
            with self.subTest(field=key), self.assertRaises(ValueError):
                self.select()

    def test_provenance_orientation_and_unknown_result(self):
        row = self.groups['train'][0]
        end = '2025-01-01T01:00:00.000Z'
        game = dict(matchId='1', seriesId='1', isPro=True, startedAtUs=row['featureHistoryCutoffAtUs'],
                    completedAtUs=exp.micros(end), fetchedAtUs=exp.micros(end), receiptSha256='a', radiantWin=False)
        label = dict(matchId='1', teamAWon=True, completedAt=end, verifiedAt=end, receiptId='7',
                     sourceEvidence=dict(receiptId='7', receiptFetchedAt=end, payloadSha256='a'))
        meta = dict(matchId='1', seriesProvider='opendota', sourceSeriesId='1',
                    startedAt=row['startedAt'], completedAt=end)
        until = self.windows['train']['until']
        self.assertEqual(exp.verified_label(row, label, game, meta, until), 1)
        self.assertEqual(exp.verified_label(dict(row, teamASide='radiant'), dict(label, teamAWon=False),
                                            game, meta, until), 0)
        for obj, change in [(game, dict(isPro=False)), (game, dict(radiantWin=None)),
                            (game, dict(receiptSha256='b')), (meta, dict(sourceSeriesId='2')),
                            (label, dict(verifiedAt=row['startedAt'])), (label, dict(teamAWon=1)),
                            (label, dict(teamAWon=False)), (label, dict(receiptId='8'))]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                args = [dict(x, **change) if x is obj else x for x in (label, game, meta)]
                exp.verified_label(row, *args, until)
        with self.assertRaises(ValueError):
            exp.verified_label(row, label, game, meta, end)
        with self.assertRaisesRegex(ValueError, 'Missing verified'):
            exp.targets([row], {}, {}, {}, until, 1)
        with self.assertRaisesRegex(ValueError, 'class support'):
            exp.targets([row], {'1': label}, {'1': game}, {'1': meta}, until, 1)

    def test_raw_logistic_prefixes_tie_smallest_c_and_node_parity(self):
        x = np.zeros((4, 14))
        x[:, 0] = [-1., -2., 2., 1.]
        y = np.array([0, 0, 1, 1])
        order = json.loads((exp.EVIDENCE / 's3-04-h3-common-development-tables.json').read_bytes())['featureOrder']
        with threadpool_limits(limits=1):
            models, fixed, selection = exp.fit(x, y, x * 0, y, self.plan, self.policy['fitting'])
            self.assertEqual([m.n_features_in_ for m in models.values()], [2, 6, 14])
            self.assertEqual({r['selectedC'] for r in selection.values()}, {.01})
            self.assertTrue(all(m.C == 1 and not m.fit_intercept for m in fixed.values()))
            self.assertTrue(exp.parity(order['H3WithProfiles'], models, x)['passed'])
            np.testing.assert_allclose(exp.raw_predictions(models, x)['H2'], exp.raw_predictions(models, x)['H3'])

    def test_paired_map_weighted_series_intervals_and_changes(self):
        rows = [dict(seriesKey=s, matchId=str(i)) for i, s in enumerate(('a', 'b', 'a'))]
        meta = {r['matchId']: dict(leagueId='13') for r in rows}
        scores = dict(H2=np.array([.49, .6, .2]), H3=np.array([.5, .4, .9]))
        scored = exp.score_rows(rows, [1, 1, 1], scores, meta, 1e-15)
        pair = exp.compare(scored, 'H3', 'H2', self.plan['bootstrap'])
        self.assertEqual((pair['corrected'], pair['lost']), (2, 1))
        self.assertAlmostEqual(pair['logLoss']['delta'], np.mean(np.log(scores['H2']/scores['H3'])))
        self.assertAlmostEqual(pair['logLoss']['lower'], np.mean(np.log([.49/.5, .2/.9])))
        self.assertAlmostEqual(pair['logLoss']['upper'], np.log(.6/.4))
        self.assertEqual(exp.summary(scored)['series'], 2)
        with self.assertRaises(ValueError):
            exp.score_rows(rows, [1, 1, 1], dict(H2=np.array([.1, 1.1, .2])), meta, 1e-15)

    def test_committed_report_is_raw_non_deployable_and_aggregate_only(self):
        report = exp.read_pinned(exp.REPORT, '4bba3c76559a15403afce448734e7c5732c90c837678ec5c223e072379dd7ca3')
        for k in ('deployable', 'independentTest', 'officialGateEvaluated'):
            self.assertIs(report[k], False)
        self.assertEqual(report['planSha256'], exp.PLAN_SHA)
        self.assertEqual(report['calibration']['used'], 0)
        self.assertEqual(sum(r['maps'] for r in report['developmentByLeague'].values()), report['development']['maps'])
        for key in ('teamAWon', 'matchId', 'coefficients', 'predictions', 'receiptId'):
            self.assertNotIn('"'+key+'"', json.dumps(report))
