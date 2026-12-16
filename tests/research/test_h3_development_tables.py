import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from build_h3_development_tables import series_gaps, validate_history, whole_maps


class DevelopmentTablesTest(unittest.TestCase):
    def test_partial_inputs_or_unverified_membership_exclude_whole_series(self):
        groups = {'A': ['1', '2'], 'B': ['3'], 'C': ['4'], 'D': ['5']}
        membership = {
            'A': {'status': 'complete_map_list', 'sourceMapIds': ['1', '2']},
            'B': {'status': 'complete_map_list', 'sourceMapIds': ['3']},
            'C': {'status': 'different_map_list', 'sourceMapIds': ['4']},
            'D': {'status': 'complete_map_list', 'sourceMapIds': ['5', '6']},
        }
        self.assertEqual(whole_maps(groups, membership, {'1', '3', '4', '5'}), {'B': ['3']})

    def test_scoped_history_cannot_be_used_by_another_series(self):
        first = {'seriesId': '2', 'startedAtUs': '100'}
        history = [{'matchId': '1', 'seriesId': '1', 'isPro': True, 'startedAtUs': '80', 'completedAtUs': '90'}]
        validate_history(history, first, 'A', '1', {'1': '1'}, {}, {'1': ({'A'}, 99)})
        with self.assertRaisesRegex(ValueError, 'Wrong series or cutoff'):
            validate_history(history, first, 'B', '1', {'1': '1'}, {}, {'1': ({'A'}, 99)})
        with self.assertRaisesRegex(ValueError, 'Wrong series or cutoff'):
            validate_history(history, first, 'A', '1', {'1': '1'}, {}, {'1': ({'A'}, 100)})

    def test_partial_series_reports_its_archived_missing_map(self):
        groups = {'A': ['1'], 'B': ['3']}
        membership = {'A': {'status': 'complete_map_list', 'sourceMapIds': ['1', '2']}}
        self.assertEqual(series_gaps(groups, membership, {'1': {}}, {}), [
            {'seriesKey': 'A', 'archiveStatus': 'complete_map_list', 'eligibleMaps': ['1'], 'missingMaps': ['2']},
        ])

    def test_later_map_cannot_add_history_from_inside_the_series(self):
        first = {'seriesId': '2', 'startedAtUs': '100000000'}
        history = [{'matchId': '1', 'seriesId': '1', 'isPro': True, 'startedAtUs': '80000000',
                    'completedAtUs': '90000000'}]
        with self.assertRaisesRegex(ValueError, 'Missing or late history clock'):
            validate_history(history, first, 'A', '1', {'1': '1'},
                             {'1': {'parsedDateTime': 99, 'statsDateTime': 100}}, {})
