import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from plan_h3_bracket_requests import covered_map_count, scheduled_requests
from review_h3_first_batches import terminal_score


class BracketQueueTest(unittest.TestCase):
    def test_partial_window_or_flagged_bracket_never_counts_as_a_whole_series(self):
        groups = {'whole': {'1','2'}, 'cross': {'3'}, 'partial': {'4','5'}, 'invalid': {'6'}}
        membership = {key: dict(status='complete_map_list', sourceMapIds=sorted(ids)) for key, ids in groups.items()}
        membership['cross']['sourceMapIds'] = ['3','7']
        membership['invalid']['status'] = 'map_count_outside_format'
        actual = covered_map_count(groups, membership, {'1','2','3','4','6'})
        self.assertEqual(actual, dict(series=['whole'], wholeSeries=1, maps=2))

    def test_bracket_score_checks_length_completion_and_recorded_maps(self):
        node = dict(team_id_1=4, team_id_2=9, team_1_wins=1, team_2_wins=1,
                    matches=[dict(winning_team_id=4), dict(winning_team_id=9)])
        self.assertTrue(terminal_score(node, 2, 2))
        self.assertFalse(terminal_score(node, 3, 2))
        node['matches'].append(dict(winning_team_id=9))
        node['team_2_wins'] = 2
        self.assertTrue(terminal_score(node, 3, 3))
        node['matches'][0]['winning_team_id'] = 99
        self.assertFalse(terminal_score(node, 3, 3))

    def test_no_repeat_requests_per_kind_within_a_new_plan(self):
        event = dict(batches=[dict(headerIds=['1'], clockIds=['1','2'])])
        self.assertEqual(len(scheduled_requests([event], {'2':'6934'}, {})), 3)
        with self.assertRaises(ValueError):
            scheduled_requests([event], {}, {'2': {}})
        with self.assertRaises(ValueError):
            scheduled_requests([event,event], {}, {})
