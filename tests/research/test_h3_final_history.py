import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_final_history import confirmed_series


class FinalHistoryMembershipTest(unittest.TestCase):
    def setUp(self):
        self.native = dict(match_ids=['1001', '1002'], series_id=88, start_time=100, team_id_1=12, team_id_2=13)
        self.published = dict(teamIds=[13, 12], score=[2, 0], links=['https://example.test/series'])
        common = dict(duration=10, series_id=88, leagueid=77, series_type=1, lobby_type=1)
        self.maps = {
            'od-1001.json': dict(**common, match_id=1001, start_time=100,
                                radiant_team_id=12, dire_team_id=13, radiant_win=False),
            'od-1002.json': dict(**common, match_id=1002, start_time=115,
                                radiant_team_id=13, dire_team_id=12, radiant_win=True),
        }

    def verify(self, cutoff=126_000_000):
        return confirmed_series(self.maps.__getitem__, self.native, 77, self.published, cutoff)

    def test_published_winner_can_change_map_sides(self):
        self.assertEqual(self.verify()['sourceMapIds'], ['1001', '1002'])

    def test_incomplete_listing_despite_valid_individual_maps(self):
        self.published['score'] = [2, 1]
        with self.assertRaisesRegex(ValueError, 'published final score'):
            self.verify()

    def test_map_completion_at_cutoff_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'time differs'):
            self.verify(cutoff=125_000_000)

    def test_map_results_must_match_published_score(self):
        self.maps['od-1002.json']['radiant_win'] = False
        with self.assertRaisesRegex(ValueError, 'Per-map winners'):
            self.verify()

    def test_map_after_terminal_score_is_rejected(self):
        self.native['match_ids'].append('1003')
        self.published['score'] = [2, 1]
        self.maps['od-1003.json'] = dict(self.maps['od-1002.json'], match_id=1003, start_time=130, radiant_win=False)
        with self.assertRaisesRegex(ValueError, 'after a terminal score'):
            self.verify(cutoff=141_000_000)
