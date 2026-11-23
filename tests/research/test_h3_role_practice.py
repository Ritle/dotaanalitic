import sys
import unittest
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_h3_role_practice import WINDOW_US, classify, identity, slot_counts


class RolePractice(unittest.TestCase):
    def setUp(self):
        self.cutoff = 2 * WINDOW_US
        self.player = dict(playerId='1', accountId='10', heroId=3, matchIds=['5'], nRaw=1)
        self.history = {'5': dict(isPro=True, startedAtUs=WINDOW_US, completedAtUs=self.cutoff-2,
                                  fetchedAtUs=self.cutoff-1)}
        self.positions = {'5': {identity(self.player): 2}}

    def counts(self, expected=2, timely=False):
        return slot_counts(self.player, '9', self.cutoff, expected, self.history, self.positions, timely)

    def test_window_and_receipt_boundaries(self):
        self.assertEqual(self.counts(timely=True), {'allRoles': 1, 'samePosition': 1})
        self.history['5']['fetchedAtUs'] = self.cutoff
        self.assertFalse(self.counts(timely=True))
        self.assertEqual(self.counts()['allRoles'], 1)
        for field, value in [('startedAtUs', WINDOW_US-1), ('completedAtUs', self.cutoff), ('isPro', False)]:
            with self.subTest(field=field):
                with self.assertRaises(ValueError):
                    slot_counts(self.player, '9', self.cutoff, 2, {'5': {**self.history['5'], field: value}},
                                self.positions, False)

    def test_missing_position_differs_from_observed_other_position(self):
        self.assertEqual(self.counts(1)['otherPosition'], 1)
        self.assertEqual(self.counts(None)['unknownExpectedPosition'], 1)
        self.positions.clear()
        self.assertEqual(self.counts(2), {'allRoles': 1, 'unknownHistoricalPosition': 1})
        self.player.update(matchIds=[], nRaw=0)
        self.assertFalse(self.counts())

    def test_no_double_count_or_cross_account_join(self):
        self.player.update(matchIds=['5', '5'], nRaw=2)
        with self.assertRaises(ValueError):
            self.counts()
        self.player.update(matchIds=['5'], nRaw=1, accountId='11')
        with self.assertRaises(KeyError):
            self.counts()

    def test_side_coverage_and_conflicting_positions(self):
        slots = [Counter(allRoles=2, samePosition=1) for _ in range(10)]
        roles = [1, 2, 3, 4, 5] * 2
        self.assertIn('allTenWithValidExpectedFives', classify(slots, roles))
        roles[0] = 2
        self.assertNotIn('allTenWithValidExpectedFives', classify(slots, roles))
        for i in range(5):
            slots[i]['samePosition'] = 0
        self.assertNotIn('samePositionBothSidesRepresented', classify(slots, roles))
        self.assertIn('allRolesAllTen', classify(slots, roles))
