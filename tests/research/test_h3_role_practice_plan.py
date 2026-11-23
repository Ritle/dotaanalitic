import math
import sys
import unittest
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from freeze_h3_role_practice import compare_sides, comparison_members, side_input


class RolePracticePlan(unittest.TestCase):
    def test_duplicates_are_local_other_slots_still_count_and_denominator_stays_five(self):
        past = [Counter(allRoles=3, samePosition=3)] * 5
        value, states = side_input([1, 2, 4, 4, None], past)
        self.assertAlmostEqual(value, 2 * math.log1p(3) / 5)
        self.assertEqual(states, {'unknownExpected': 1, 'duplicateExpected': 2, 'observedMatchingPosition': 2})

    def test_all_missing_and_known_zero_have_distinct_reasons(self):
        past = [Counter(), Counter(allRoles=2, unknownHistoricalPosition=2),
                Counter(allRoles=2, otherPosition=2), Counter(), Counter()]
        value, states = side_input([1, 2, 3, None, None], past)
        self.assertEqual(value, 0)
        self.assertEqual(states, {'zeroObservedPractice': 1, 'noHistoricalPosition': 1,
                                  'noMatchingPosition': 1, 'unknownExpected': 2})

    def test_flipping_team_a_reverses_sign_and_partial_history_remains_usable(self):
        roles = [1, 2, 3, 4, 5] * 2
        past = [Counter(allRoles=3, samePosition=1, unknownHistoricalPosition=2)] + [Counter()] * 9
        a, states = compare_sides(roles, past, 'radiant')
        b, swapped_states = compare_sides(roles, past, 'dire')
        self.assertAlmostEqual(a, math.log(2) / 5)
        self.assertEqual(a, -b)
        self.assertEqual(states, swapped_states)
        with self.assertRaises(ValueError):
            compare_sides(roles, past, None)

    def test_known_sibling_outside_eligible_cohort_excludes_entire_series_from_score(self):
        rows = [{'matchId': '1', 'seriesKey': '["opendota","1"]', 'window': 'train'},
                {'matchId': '2', 'seriesKey': '["opendota","2"]', 'window': 'validation'}]
        groups = {('opendota', '1'): {'1'}, ('opendota', '2'): {'2', '3'}}
        self.assertEqual(comparison_members(rows, groups), {'1'})
        with self.assertRaises(ValueError):
            comparison_members(rows + [dict(rows[1], matchId='3', window='train')], groups)
