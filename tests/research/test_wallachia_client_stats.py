import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_wallachia_client_stats import client_stats
from audit_wallachia_full_client import select_commit, side_values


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

    def test_revision_must_precede_start(self):
        commits = [{'sha': str(day), 'commit': {'committer': {'date': f'2026-09-{day}T12:00:00Z'}}}
                   for day in (22, 21)]
        self.assertEqual(select_commit(commits, '2026-09-22T12:00:00Z'), '21')
        self.assertEqual(select_commit(commits, '2026-09-22T12:00:00.001Z'), '22')
        with self.assertRaises(ValueError):
            select_commit(commits, '2026-09-21T12:00:00Z')

    def test_missing_value_blocks_only_its_own_side_mean(self):
        base = {'move_speed': 300, 'attack_range': 150}
        five = [{'catalogue': base, 'client': base.copy()} for _ in range(5)]
        five[0]['client']['move_speed'] = None
        values = side_values(five, [150, 300], {'meanAttackRange': 0, 'meanMoveSpeed': 1})
        self.assertIsNone(values['move_speed']['client'])
        self.assertEqual(values['attack_range']['client'], 150)


if __name__ == '__main__':
    unittest.main()
