import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_wallachia_client_stats import client_stats


class HeroBaseStatsTest(unittest.TestCase):
    def parse(self, fields):
        return client_stats('"DOTAHeroes" { "npc_dota_hero_example" { ' + fields + ' } }',
                            'npc_dota_hero_example', 55)

    def test_only_base_fields_despite_comments_or_nested_overrides(self):
        parsed = self.parse('"HeroID" "55" // "MovementSpeed" "999"\n'
                            '"Facets" { "old" { "MovementSpeed" "275" "Note" "}" } } '
                            '"MovementSpeed" "295" "AttackRange" "150"')
        self.assertEqual(parsed, {'move_speed': 295, 'attack_range': 150})

    def test_missing_base_value_remains_unknown(self):
        parsed = self.parse('"HeroID" "55" "Ability" { "AttackRange" "900" }')
        self.assertEqual(parsed, {'move_speed': None, 'attack_range': None})

    def test_invalid_identity_duplicate_or_damaged_source_is_rejected(self):
        for fields in ('"HeroID" "56"', '"HeroID" "55" "HeroID" "55"',
                       '"HeroID" "55" "MovementSpeed" "invalid"', '"HeroID" "55" "broken'):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                self.parse(fields)


if __name__ == '__main__':
    unittest.main()
