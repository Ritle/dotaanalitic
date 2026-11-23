import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from freeze_h3_profile_comparison import check_series, deltas


class ProfileComparisonTest(unittest.TestCase):
    def test_team_a_orientation_and_units(self):
        sides = {'radiant': {'move_speed': 290.2, 'attack_range': 426},
                 'dire': {'move_speed': 300.6, 'attack_range': 326}}
        self.assertEqual(deltas(sides, 'radiant'), [-1.04, 1])
        self.assertEqual(deltas(sides, 'dire'), [1.04, -1])
        with self.assertRaises(ValueError):
            deltas(sides, None)
        for missing in (None, float('nan'), float('inf')):
            sides['radiant']['move_speed'] = missing
            with self.assertRaises(ValueError):
                deltas(sides, 'dire')

    def test_only_whole_observed_series_in_one_window(self):
        members = {'s': {'1', '2'}}
        rows = [{'matchId': str(i), 'window': 'train', 'seriesKey': 's'} for i in (1, 2)]
        check_series(rows, members)
        with self.assertRaises(ValueError):
            check_series(rows[:1], members)
        with self.assertRaises(ValueError):
            check_series(rows, {'s': {'1', '2', 'history-only'}})
        rows[1]['window'] = 'validation'
        with self.assertRaises(ValueError):
            check_series(rows, members)
        rows[1]['seriesKey'] = None
        with self.assertRaises(ValueError):
            check_series(rows, members)


if __name__ == '__main__':
    unittest.main()
