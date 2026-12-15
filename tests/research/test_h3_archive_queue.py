import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from plan_h3_after_1065960 import exact_archive
from plan_h3_after_1072323 import pair_candidates


class ArchiveQueueTest(unittest.TestCase):
    def setUp(self):
        maps = [self.map_row('1', '10', 100), self.map_row('2', '10', 200), self.map_row('3', '20', 50)]
        self.state = {
            'sources': {'history': {'maps': maps}, 'meta': [
                {'matchId': row['matchId'], 'leagueId': 'main'} for row in maps
            ]},
            'targets': [{'id': mid, 'series': '["opendota","10"]', 'window': 'train'} for mid in ('1', '2')],
            'membership': {
                '["opendota","10"]': {'status': 'complete_map_list', 'sourceMapIds': ['1', '2'], 'valveSeriesId': '10'},
                '["opendota","20"]': {'status': 'complete_map_list', 'sourceMapIds': ['3'], 'valveSeriesId': '20'},
            },
        }
        self.rows = {mid: {'complete': False, 'tags': True} for mid in ('1', '2')}
        self.builds = {mid: '6709' for mid in ('1', '2', '3')}
        self.clocks = {'3': {'parsedDateTime': 75, 'statsDateTime': 80}}
        self.profiles = {'6709': {hero: {'move_speed': 300, 'attack_range': 120} for hero in range(1, 11)}}

    @staticmethod
    def map_row(mid, series, start):
        slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
        return {'matchId': mid, 'seriesId': series, 'isPro': True, 'startedAtUs': str(start * 10**6),
                'completedAtUs': str((start + 15) * 10**6),
                'players': [{'heroId': hero, 'slot': slot, 'kills': 1} for hero, slot in enumerate(slots, 1)]}

    def audit(self):
        return exact_archive(self.state, self.rows, self.builds, self.clocks, self.profiles)

    def test_only_a_complete_series_with_exact_evidence_is_ready(self):
        self.assertEqual(self.audit()['counts'], {'coveredFromSameLeague': 1})
        self.builds.pop('2')
        self.assertEqual(self.audit()['counts'], {'noConfirmedCommonBuild': 1})
        self.state['targets'].pop()
        self.assertEqual(self.audit()['counts'], {'unverifiedWholeSeries': 1})

    def test_second_target_cannot_use_history_after_first_target_cutoff(self):
        self.clocks['3']['statsDateTime'] = 100
        self.assertEqual(self.audit()['counts'], {'missingTimelyHistory': 1})
        self.assertEqual(self.audit()['partlyCovered'], [])

    def test_cross_league_only_history_is_identified(self):
        self.state['sources']['meta'][2]['leagueId'] = 'another'
        self.assertEqual(self.audit()['counts'], {'coveredFromMultipleLeagues': 1})
        found, = self.audit()['covered']
        self.assertTrue(all(result['covered'] for result in found['allVerifiedLeagues']))
        self.assertFalse(any(result['covered'] for result in found['sameLeague']))

    def test_external_pair_scan_excludes_late_maps_scoped_sources_and_enemy_pairs(self):
        target = self.map_row('100', '10', 100)
        ally = [
            {'slot': slot, 'heroId': hero}
            for slot, hero in zip((0, 1, 2, 3, 4, 128, 129, 130, 131, 132),
                                  (12, 13, 14, 15, 16, 1, 2, 17, 18, 19), strict=True)
        ]
        enemy = [dict(player, heroId={2: 12, 12: 2}.get(player['heroId'], player['heroId'])) for player in ally]
        entries = {
            mid: {'start_time': start, 'duration': 20, 'leagueid': 17909,
                  'league_name': 'WBT', 'tier': 'professional'}
            for mid, start in [('1', 79), ('2', 80), ('3', 77), ('4', 78)]
        }
        found, = pair_candidates(entries, {'1': ally, '2': ally, '3': ally, '4': enemy}, target, 100, {'3'})
        self.assertEqual(found['matchId'], '1')
        self.assertEqual(found['radiantAllyPairs'], [(1, 2)])
