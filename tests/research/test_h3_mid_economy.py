import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_h3_mid_economy import projection, summarize, value_at_600


class MidEconomy(unittest.TestCase):
    def test_unique_exact_timestamp_and_nonnegative_measurement(self):
        self.assertEqual(value_at_600({'times': [599, 600, 660], 'gold_t': [9, 0, 8]}, 'gold_t'), 0)
        for times, values in [([599, 601], [1, 2]), ([600, 600], [1, 2]), ([0, 600], [3]),
                              ([600], [True]), ([600], [-1]), ([600], [None]), ([], None)]:
            with self.subTest(times=times, values=values):
                self.assertIsNone(value_at_600({'times': times, 'xp_t': values}, 'xp_t'))

    def test_native_slots_and_duration(self):
        mid = dict(lane_role=2, hero_id=9, player_slot=130, times=[600], gold_t=[130], xp_t=[81])
        other = dict(mid, hero_id=13, player_slot=2, gold_t=[120])
        raw = dict(players=[mid, dict(mid, lane_role=1, player_slot=3), other], duration=600)
        mids = projection(raw)
        self.assertEqual([p['heroId'] for p in mids], [13, 9])
        self.assertIsNone(projection(dict(raw, duration=599))[0]['gold_t'])
        with self.assertRaises(ValueError):
            projection(dict(raw, players=[mid, mid]))
        self.assertIsNone(projection(None))

    def test_orientation_and_separate_denominators(self):
        r = dict(slot=1, heroId=13, gold_t=100, xp_t=100)
        d = dict(slot=128, heroId=9, gold_t=90, xp_t=100)
        rows = [[r, d], None, [dict(d, slot=2, gold_t=88), dict(r, slot=130, xp_t=None)]]
        direct, reverse = (summarize(pair, rows) for pair in ([13, 9], [9, 13]))
        self.assertEqual([direct[k] for k in ('priorMaps', 'goldN', 'xpN', 'bothN')], [3, 2, 1, 1])
        self.assertEqual(direct['heroAOnDireInReadReceipts'], 1)
        self.assertEqual(direct['meanGoldDeltaAB'], 11)
        self.assertEqual(reverse['meanGoldDeltaAB'], -11)
        self.assertEqual(direct['meanXpDeltaAB'], 0)
        self.assertIsNone(summarize(None, [])['meanGoldDeltaAB'])
        self.assertIsNone(summarize([13, 9], [None])['meanXpDeltaAB'])
        with self.assertRaises(ValueError):
            summarize([13, 18], rows)
