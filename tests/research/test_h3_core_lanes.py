import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_h3_core_lanes import SLOTS, core_lanes, prior_maps, source_index


class CoreLanes(unittest.TestCase):
    heroes = list(range(11, 16)) + list(range(21, 26))
    roles = [1, 2, 3, 4, 5] * 2
    lanes = [1, 2, 3, 3, 1] * 2

    def test_key_follows_carry_when_native_sides_swap(self):
        observed = core_lanes(self.heroes, self.roles, self.lanes)
        self.assertEqual(observed, [((11, 23), 'identified'), ((21, 13), 'identified')])
        swapped = self.heroes[5:] + self.heroes[:5]
        self.assertEqual(core_lanes(swapped, self.roles, self.lanes), observed[::-1])
        alternate_supports = [11, 12, 13, 44, 45, 21, 22, 23, 54, 55]
        self.assertEqual(core_lanes(alternate_supports, self.roles, self.lanes), observed)

    def test_ignores_support_roles_for_expectation_and_checks_only_core_lane_codes(self):
        roles = [1, None, 3, None, None] * 2
        expected = core_lanes(self.heroes, roles)
        self.assertEqual(expected, core_lanes(self.heroes, self.roles, [1, None, 3, None, None] * 2))
        self.assertEqual(core_lanes(self.heroes, roles, self.lanes), [(None, 'incompletePositions')] * 2)
        for code, reason in [(None, 'unknownCoreLane'), (True, 'unknownCoreLane'), (3, 'outsideExpectedLane')]:
            a, b = core_lanes(self.heroes, self.roles, [code, *self.lanes[1:]])
            self.assertEqual(a, (None, reason))
            self.assertEqual(b, expected[1])
        self.assertEqual(core_lanes(self.heroes, [1, 1, 3, 4, 5] + roles[5:])[0], (None, 'duplicateRole'))
        self.assertEqual(core_lanes(self.heroes, [None, *roles[1:]])[0], (None, 'missingRole'))

    def test_partial_sources_and_strict_temporal_binding(self):
        h = dict(seriesId='a', receiptSha256='sha', startedAtUs='100', completedAtUs='200', fetchedAtUs='300',
                 players=[dict(slot=s, heroId=v) for s, v in zip(SLOTS, self.heroes)])
        history = {'1': h, '2': h | {'seriesId': None}, '3': h}
        extra = {'1': dict(sha='sha', lanes=self.lanes)}
        indexed, _, duos, counts = source_index({}, history, extra, {'1': self.roles})
        self.assertEqual(duos['1', (11, 23)], ((11, 15), (23, 24)))
        self.assertEqual(counts['unknownSeriesMaps'], 1)
        self.assertEqual(counts['mapsWithoutSnapshot'], 1)
        entries = indexed[11, 23]
        self.assertEqual(prior_maps(entries, '9', 'b', 300, False), ['1'])
        for mid, series, cutoff, timely in [('9', 'a', 301, False), ('1', 'b', 301, False),
                                            ('9', 'b', 200, False), ('9', 'b', 300, True)]:
            self.assertEqual(prior_maps(entries, mid, series, cutoff, timely), [])
        with self.assertRaises(ValueError):
            source_index({}, history, extra, {})
        with self.assertRaises(ValueError):
            source_index({}, history, {'1': dict(sha='wrong', lanes=self.lanes)}, {'1': self.roles})
