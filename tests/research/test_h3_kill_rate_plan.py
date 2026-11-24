import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from freeze_h3_kill_rate import WINDOW_US, draft_delta, hero_rate, ordered_picks


class KillRatePlan(unittest.TestCase):
    def test_rate_pools_time_including_observed_zero_only(self):
        cutoff = WINDOW_US + 10
        history = [(10, 600_000_010, 'other', 3), (10, 1_200_000_010, 'other', 0),
                   (10, 900_000_010, 'other', None)]
        self.assertEqual(hero_rate(history, cutoff, 'target'), (2, 1))
        self.assertEqual(hero_rate(history[1:], cutoff, 'target'), (1, 0))

    def test_cutoff_and_series_exclusions(self):
        cutoff = WINDOW_US + 10
        rows = [(9, cutoff-1, 'other', 1), (10, cutoff, 'other', 2),
                (11, cutoff-1, 'target', 3), (11, cutoff-1, None, 4),
                (cutoff, cutoff+1, 'other', 5), (10, cutoff-1, 'other', None)]
        self.assertEqual(hero_rate(rows, cutoff, 'target'), (0, None))

    def test_partial_fives_keep_zero_and_missing_distinct(self):
        empty = (0, None)
        a = [(1, 0), (2, 4)] + [empty]*3
        b = [(1, 3)] + [empty]*4
        self.assertEqual(draft_delta(a+b), -1)
        self.assertEqual(draft_delta(b+a), 1)
        self.assertIsNone(draft_delta(a+[empty]*5))

    def test_team_order_uses_slots_and_checks_unique_picks(self):
        picks = [{'slot': slot, 'heroId': i+1} for i, slot in enumerate([0,1,2,3,4,128,129,130,131,132])]
        self.assertEqual(ordered_picks(picks[::-1], 'dire'), picks[5:] + picks[:5])
        self.assertEqual(ordered_picks(picks[::-1], 'radiant'), picks)
        picks[2]['heroId'] = picks[0]['heroId']
        with self.assertRaises(ValueError):
            ordered_picks(picks, 'radiant')
