import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from freeze_h3_core_economy import LANES, contrast, freeze_row


def lane(gold, gold_n, xp=None, xp_n=0):
    return dict(priorN=max(gold_n, xp_n), goldN=gold_n, meanGoldCarryMinusOff=gold,
                xpN=xp_n, meanXpCarryMinusOff=xp)


class CoreEconomyPlan(unittest.TestCase):
    def row(self, a, b, side='radiant', **overrides):
        base = dict(matchId='1', window='train', teamASide=side, seriesKey='s',
                    startedAt='t', inputs=[.1, -.2, 999], inWholeSeriesComparison=False)
        h2 = dict(base, nominalWindow='train', inputs={'elo': .1, 'practice': -.2}) | overrides
        evidence = dict(matchId='1', window='train', retrospective=dict(zip(LANES, (a, b))))
        return freeze_row(base, h2, evidence, ['elo', 'practice'])

    def test_common_role_gap_and_shift_cancel_even_with_unequal_samples(self):
        for shift in (0, -500, 2000):
            a = lane(800 + shift, 7)
            self.assertEqual(self.row(a, lane(800 + shift, 1))['inputs'][2], 0)
            self.assertEqual(self.row(a, lane(400 + shift, 1))['inputs'][2], .1)

    def test_swapping_team_a_inverts_each_metric_and_its_counts(self):
        a, b = lane(2000, 3, -400, 1), lane(1000, 5, 0, 8)
        first, swapped = self.row(a, b), self.row(a, b, 'dire')
        self.assertEqual(first['inputs'], [.1, -.2, .5, -.1])
        self.assertEqual(swapped['inputs'], [.1, -.2, -.5, .1])
        self.assertEqual((swapped['goldN'], swapped['xpN']), ([5, 3], [8, 1]))
        self.assertFalse(swapped['inWholeSeriesComparison'])

    def test_missing_history_is_neutral_per_metric_and_retains_sample_counts(self):
        for side in ('radiant', 'dire'):
            row = self.row(lane(999, 5, 0, 2), lane(None, 0, 0, 1), side)
            self.assertEqual(row['inputs'][2:], [0, 0])
            self.assertEqual(min(row['goldN']), 0)
            self.assertEqual(min(row['xpN']), 1)
        row = self.row(lane(None, 0), lane(None, 0))
        self.assertEqual(row['inputs'], [.1, -.2, 0, 0])
        self.assertEqual(row['goldN'], [0, 0])

    def test_invalid_data_is_rejected_even_when_opposite_lane_missing(self):
        for mean, n in [(None, 1), (0, 0), (float('nan'), 1), (500, True), (100, -1)]:
            with self.subTest(mean=mean, n=n), self.assertRaises(ValueError):
                contrast(lane(None, 0), lane(mean, n), 'goldN', 'meanGoldCarryMinusOff')

    def test_identity_and_baseline_are_bound_to_h2(self):
        empty = lane(None, 0)
        for changes in [dict(matchId='2'), dict(teamASide='dire'), dict(seriesKey='other'),
                        dict(inputs={'elo': .1, 'practice': .2})]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.row(empty, empty, **changes)
        with self.assertRaises(ValueError):
            self.row(empty, empty, 'unknown')
