import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_h3_mid_matchups import SLOTS, WINDOW_US, history_index, pair, prior_ids


class MidMatchups(unittest.TestCase):
    def setUp(self):
        self.heroes = list(range(1, 11))
        self.lanes = [1, 2, 3, 3, 1, 2, 3, 1, 1, 3]

    def test_unique_suggestion_per_side(self):
        self.assertEqual(pair(self.heroes, self.lanes), (2, 6))
        self.assertIsNone(pair(self.heroes, [2, *self.lanes[1:]]))
        self.assertIsNone(pair(self.heroes, self.lanes[:5] + [None] * 5))
        with self.assertRaises(ValueError):
            pair(self.heroes[:9], self.lanes)

    def test_other_series_time_window_and_strict_receipt(self):
        t = WINDOW_US * 2
        observations = {(2, 6): [
            ('10', 'earlier', t-WINDOW_US, t-5, t-1), ('11', 'earlier', t-WINDOW_US-1, t-5, t-1),
            ('12', 'earlier', t-8, t, t+1), ('13', 'target', t-8, t-3, t-2),
            ('14', 'earlier', t-8, t-3, t), ('15', 'earlier', t-8, t-3, t-2)]}
        self.assertEqual(prior_ids(observations, (6, 2), '15', 'target', t, False), ['10', '14'])
        self.assertEqual(prior_ids(observations, (2, 6), '15', 'target', t, True), ['10'])
        self.assertEqual(prior_ids(observations, None, '15', 'target', t, True), [])

    def test_missing_lanes_only_enlarge_opposing_pair_upper_bound(self):
        source = dict(seriesId='abc', players=[{'slot': s, 'heroId': h} for s, h in zip(SLOTS, self.heroes)],
                      receiptSha256='abc', startedAtUs='1', completedAtUs='3', fetchedAtUs='4')
        history = {str(i): source for i in range(1, 5)}
        history['5'] = {**source, 'seriesId': None}
        extra = {'1': {'sha': 'abc', 'lanes': self.lanes}, '2': {'sha': 'abc', 'lanes': [2, *self.lanes[1:]]},
                 '3': {'sha': 'abc', 'lanes': [None, *self.lanes[1:]]}}
        observed, possible, counts = history_index({}, history, extra)
        self.assertEqual([r[0] for r in observed[(2, 6)]], ['1'])
        self.assertEqual([r[0] for r in possible[(2, 6)]], ['3', '4'])
        self.assertNotIn((1, 2), possible)
        self.assertEqual(counts, {'unknownSeries': 1, 'completeButAmbiguous': 1,
                                  'missingCompleteLaneCodes': 2, 'uniqueMidBothSides': 1})
        extra['1']['sha'] = 'different'
        with self.assertRaises(ValueError):
            history_index({}, history, extra)
