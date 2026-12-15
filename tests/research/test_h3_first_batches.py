import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_cct_1072296 import published_membership
from review_h3_first_batches import needed_clocks, source_membership


def league(map_ids, node_type=2, series_type=1):
    node = dict(matches=[dict(match_id=i) for i in map_ids], node_type=node_type,
                has_started=True, is_completed=True, node_id=1, series_id=4, team_id_1=20, team_id_2=21)
    info = dict(series_id=4, series_type=series_type, team_id_1=21, team_id_2=20, match_ids=map_ids.copy())
    return dict(node_groups=[dict(nodes=[], node_groups=[dict(nodes=[node], node_groups=[])])], series_infos=[info])


class FirstBatchMembershipTest(unittest.TestCase):
    def test_clock_requests_follow_actual_build_and_are_deduplicated(self):
        batch = dict(buildHypothesis='6852', clockIds=['8'],
                     batch=[dict(historyToVerify={'1':'8', '2':'8', '3':'9', '4':'7'})])
        rows = {mid: dict(complete=mid == '4') for mid in '1234'}
        builds = {mid:'6852' for mid in '1234789'}
        builds['3'] = '6856'
        self.assertEqual(needed_clocks(batch, rows, builds), {'8'})
        del builds['8']
        self.assertEqual(needed_clocks(batch, rows, builds), set())
        builds['3'] = '6852'
        with self.assertRaisesRegex(ValueError, 'Unplanned'):
            needed_clocks(batch, rows, builds)

    def test_full_bo2_and_missing_third_map_in_bo3(self):
        self.assertEqual(source_membership(league([1,2],4,3), {'1','2'}, '4')['status'], 'complete_map_list')
        row = source_membership(league([1,2,3]), {'1','2'}, '4')
        self.assertEqual(row['status'], 'different_map_list')
        self.assertEqual(row['missingFromLocal'], ['3'])

    def test_singleton_and_duplicate_map_do_not_prove_complete_bo3(self):
        self.assertEqual(source_membership(league([1]), {'1'}, '4')['status'], 'map_count_outside_format')
        self.assertNotEqual(source_membership(league([1,1]), {'1'}, '4')['status'], 'complete_map_list')

    def test_same_number_without_shared_maps_or_disagreeing_lists(self):
        data = league([2,3])
        self.assertEqual(source_membership(data, {'8'}, '4')['status'], 'ambiguous_or_missing_bracket_node')
        data['series_infos'][0]['match_ids'] = [2,3,4]
        self.assertEqual(source_membership(data, {'2','3'}, '4')['status'], 'bracket_and_series_info_disagree')

    def test_published_series_must_match_the_complete_valve_score(self):
        data = league([1, 2])
        node = data['node_groups'][0]['node_groups'][0]['nodes'][0]
        node.update(team_1_wins=2, team_2_wins=0)
        for game in node['matches']:
            game['winning_team_id'] = 20
        published = dict(seriesId='4', maps=['1', '2'], team1=20, team2=21, score=[2, 0])
        self.assertEqual(published_membership(data, published)['sourceMapIds'], ['1', '2'])
        with self.assertRaisesRegex(ValueError, 'score differ'):
            published_membership(data, {**published, 'score': [0, 2]})
