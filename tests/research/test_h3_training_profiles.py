import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_h3_training_profiles import client_profiles, count_coverage, side_means


class TrainingProfileCoverageTest(unittest.TestCase):
    def test_archive_matches_direct_hero_only(self):
        source = ('"DOTAHeroes" { "Version" "1" "base" { "AttackRange" "120" } '
                  '"old" { "a" { "hero" { "HeroID" "55" } } } '
                  '"hero" { "HeroID" "55" // }\n "MovementSpeed" "290" } }')
        self.assertEqual(client_profiles(source, {'hero': 55}), {55: {'move_speed': 290, 'attack_range': None}})
        with self.assertRaises(ValueError):
            client_profiles(source[:-1], {'hero': 55})
        with self.assertRaises(ValueError):
            client_profiles(source[:-1] + '"hero" { "HeroID" "55" } }', {'hero': 55})

    def test_sides_from_slots_and_missing_dire_hero(self):
        slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
        players = [{'player_slot': slot, 'hero_id': index + 1} for index, slot in enumerate(slots)]
        profiles = {i: {'move_speed': 300 + i, 'attack_range': 150} for i in range(1, 10)}
        means = side_means(list(reversed(players)), profiles)
        self.assertEqual(means['radiant']['move_speed'], 303)
        self.assertEqual(means['dire'], {'move_speed': None, 'attack_range': None})
        players[-1]['hero_id'] = 1
        with self.assertRaises(ValueError):
            side_means(players, profiles)

    def test_series_with_history_only_or_other_window_sibling_is_incomplete(self):
        groups = {'one': {'11', '12'}, 'two': {'21', '22'}, 'three': {'31', '32'}}
        self.assertEqual(count_coverage({'11', '12', '21', '31', 'unknown'}, groups),
                         {'maps': 5, 'wholeObservedSeries': 1, 'mapsInWholeSeries': 2})


if __name__ == '__main__':
    unittest.main()
