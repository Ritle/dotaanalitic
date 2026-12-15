import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from plan_h3_after_1065960 import exact_archive
from plan_h3_after_1072296 import screen_history
from plan_h3_after_1072323 import pair_candidates
from plan_h3_after_birmingham_6725 import prioritize_recovery
from review_h3_birmingham_6725_cross_event import pair_hits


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

    def test_single_map_recovery_respects_builds_and_first_map_cutoff(self):
        first, target, donor = self.state['sources']['history']['maps']
        late = self.map_row('4', '21', 55)
        wrong_build = self.map_row('5', '22', 56)
        incomplete = self.map_row('6', '23', 57)
        sibling = self.map_row('7', '10', 58)
        builds = {**self.builds, '4': '6709', '5': '6711'}
        clocks = {**self.clocks, '4': {'parsedDateTime': 99, 'statsDateTime': 100},
                  '5': {'parsedDateTime': 75, 'statsDateTime': 80}}
        candidates, blocked = screen_history(first, [(target, [], set())],
                                             [donor, late, wrong_build, incomplete, sibling], builds, clocks,
                                             self.state['membership'], '6709', 0)
        self.assertEqual([(row['matchId'], row['missingEvidence']) for row in candidates],
                         [('3', []), ('6', ['serverBuild', 'processingTimes', 'wholeSeries'])])
        self.assertEqual(blocked, {'differentBuild': ['5'], 'lateProcessing': ['4']})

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

    def test_external_pair_scan_handles_different_series_cutoffs(self):
        on_first_cutoff = self.map_row('1', '10', 100)
        early = self.map_row('2', '20', 99)
        after_both = self.map_row('3', '30', 101)
        entries = {row['matchId']: dict(series_id=row['seriesId'], start_time=int(row['startedAtUs']) // 10**6,
                                      duration=15) for row in (on_first_cutoff, early, after_both)}
        drafts = {row['matchId']: row['players'] for row in (on_first_cutoff, early, after_both)}
        needs = {'first': (115 * 10**6, {(1, 2)}), 'second': (116 * 10**6, {(1, 2)})}
        self.assertEqual(pair_hits(entries, drafts, needs, set()),
                         {'1': {'second': [(1, 2)]}, '2': {'first': [(1, 2)], 'second': [(1, 2)]}})
        self.assertNotIn('2', pair_hits(entries, drafts, needs, {'2'}))

    def test_final_recovery_prefers_single_gaps_and_keeps_a_reserve(self):
        recovery, exact = [], []
        for sid, cutoff, pair_counts in [
            ('1', '04:00:00', {'radiantAlly': 0, 'direAlly': 0, 'opposing': 1}),
            ('2', '03:00:00', {'radiantAlly': 0, 'direAlly': 1, 'opposing': 1}),
            ('3', '02:00:00', {'radiantAlly': 1, 'direAlly': 1, 'opposing': 0}),
            ('4', '01:00:00', {'radiantAlly': 1, 'direAlly': 0, 'opposing': 1}),
        ]:
            target, other = sid + '1', sid + '2'
            recovery.append(dict(seriesId=sid, targetIds=[target, other], missingTargets=[target],
                                 leagueId='1', serverBuild='6711', candidates=[],
                                 searchFrom='2026-02-19T00:00:00Z', cutoffAt=f'2026-02-19T{cutoff}Z'))
            missing = dict(covered=False, pairs=pair_counts, heroesWithKills=[1, 1])
            exact.append(dict(seriesId=sid, targetIds=[target, other], allVerifiedLeagues=[missing, {'covered': True}]))
        priority = prioritize_recovery(recovery, exact, 6)
        self.assertEqual([row['seriesId'] for row in priority['primary']], ['4', '3', '2'])
        self.assertEqual([row['seriesId'] for row in priority['reserve']], ['1'])
        self.assertEqual(priority['maximumPrimaryAdditionalMaps'], 6)
