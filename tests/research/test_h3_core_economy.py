import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_h3_core_economy import LANES, SLOTS, projection, summarize


class CoreEconomy(unittest.TestCase):
    def setUp(self):
        self.players = [dict(player_slot=slot, hero_id=i+1, position_est=i%5+1, lane_role=[1, 2, 3, 3, 1][i%5],
                             times=[0, 599, 600], gold_t=[0, 123, 100*i], xp_t=[0, 456, 0])
                        for i, slot in enumerate(SLOTS)]

    def test_projection_uses_roles_native_slots_and_exact_time(self):
        def project(duration):
            return projection(dict(players=self.players[::-1], duration=duration))
        pair = project(600)[LANES[1]]
        self.assertEqual([(p['heroId'], p['gold_t']) for p in pair], [(6, 500), (3, 200)])
        self.assertEqual(project(600)[LANES[0]][0]['gold_t'], 0)
        self.assertIsNone(project(599)[LANES[1]][0]['xp_t'])
        self.players[5]['times'] = [0, 600, 600]
        self.assertIsNone(project(600)[LANES[1]][0]['gold_t'])
        self.players[5]['lane_role'] = 3
        self.assertNotIn(LANES[1], project(600))

    def test_side_swap_preserves_sign_and_direction_is_required(self):
        core = projection(dict(players=self.players, duration=600))[LANES[1]]
        flipped = [dict(core[0], slot=0), dict(core[1], slot=130)]
        sources = {'1': {'lanes': {LANES[1]: core}}, '2': {'lanes': {LANES[0]: flipped}}}
        s = summarize([6, 3], LANES[0], ['1', '2'], sources)
        self.assertEqual((s['swappedNativeSides'], s['bothN'], s['meanGoldCarryMinusOff'], s['meanXpCarryMinusOff']),
                         (1, 2, 300, 0))
        with self.assertRaises(ValueError):
            summarize([3, 6], LANES[0], ['1'], sources)
        with self.assertRaises(ValueError):
            summarize([6, 3], LANES[0], ['1', '1'], sources)

    def test_missing_joint_or_partial_history(self):
        c, o = projection(dict(players=self.players, duration=600))[LANES[1]]
        sources = {'1': {'lanes': {LANES[1]: [dict(c, xp_t=None), o]}},
                   '2': {'lanes': {LANES[1]: [c, dict(o, gold_t=None)]}}, '3': {'lanes': None}}
        s = summarize([6, 3], LANES[1], ['1', '2', '3'], sources)
        self.assertEqual([s[k] for k in ('priorN', 'missingReceipts', 'goldN', 'xpN', 'bothN')], [3, 1, 1, 1, 0])
        self.assertEqual(s['meanXpCarryMinusOff'], 0)
        self.assertIsNone(summarize(None, LANES[1], [], sources)['meanGoldCarryMinusOff'])
