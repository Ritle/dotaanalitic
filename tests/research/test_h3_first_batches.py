import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_first_batches import source_membership


def league(map_ids, node_type=2, series_type=1):
    node = dict(matches=[dict(match_id=i) for i in map_ids], node_type=node_type,
                has_started=True, is_completed=True, node_id=1, series_id=4, team_id_1=20, team_id_2=21)
    info = dict(series_id=4, series_type=series_type, team_id_1=21, team_id_2=20, match_ids=map_ids.copy())
    return dict(node_groups=[dict(nodes=[], node_groups=[dict(nodes=[node], node_groups=[])])], series_infos=[info])


class FirstBatchMembershipTest(unittest.TestCase):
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
