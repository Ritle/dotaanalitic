import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from freeze_h3_first_tower import WINDOW_US, combine, hero_input, signed_tempo


class FirstTowerPlan(unittest.TestCase):
    def test_early_pressure_counts_more_and_ownership_reverses_sign(self):
        self.assertEqual(signed_tempo(600, False), .5)
        self.assertEqual(signed_tempo(600, True), -.5)
        self.assertGreater(signed_tempo(300, False), signed_tempo(900, False))
        self.assertEqual(signed_tempo(0, False), 1)

    def test_historical_clocks_series_and_small_sample(self):
        cutoff = WINDOW_US + 10
        rows = [(10, cutoff-1, 'older', .5), (9, cutoff-1, 'older', -.5),
                (10, cutoff, 'older', -.5), (10, cutoff-1, 'target', -.5),
                (10, cutoff-1, None, -.5)]
        self.assertEqual(hero_input(rows, cutoff, 'target'), (1, 0, .125))
        self.assertEqual(hero_input([], cutoff, 'target'), (0, 0, 0))
        self.assertEqual(hero_input(rows[:1] + [(11, cutoff-2, 'older', -.5)], cutoff, 'target'), (2, 1, 0))

    def test_fives_keep_denominator_and_swap_sign(self):
        empty = (0, 0, 0)
        a, b = [(1, 0, .125)] + [empty]*4, [(1, 1, -.125)] + [empty]*4
        self.assertEqual(combine(a+b), .05)
        self.assertEqual(combine(b+a), -.05)
        self.assertEqual(combine(a+[empty]*5), 0)
        self.assertEqual(combine(b+b), 0)
