import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_h3_side_lanes import SLOTS, WINDOW_US, expected_matchups, history_sources, observed_matchups, prior_maps


class SideLanes(unittest.TestCase):
    heroes = [11, 12, 13, 14, 15, 21, 22, 23, 24, 25]
    roles = [1, 2, 3, 4, 5] * 2
    codes = [1, 2, 3, 3, 1] * 2

    def test_canonical_duos_preserve_safe_vs_off_across_native_side_swap(self):
        key = ((11, 15), (23, 24))
        self.assertEqual(expected_matchups(self.heroes, self.roles)[0][0], key)
        self.assertEqual(observed_matchups(self.heroes, self.codes)[0][0], key)
        swap = self.heroes[5:] + self.heroes[:5]
        self.assertEqual(observed_matchups(swap, self.codes)[1][0], key)
        shuffled = [15, 12, 13, 14, 11, 21, 22, 24, 23, 25]
        self.assertEqual(observed_matchups(shuffled, self.codes)[0][0], key)
        reverse_codes = [3, 2, 1, 1, 3] * 2
        self.assertEqual(observed_matchups(self.heroes, reverse_codes)[1][0], key[::-1])
        self.assertNotEqual(key, key[::-1])

    def test_missing_duplicate_and_nonstandard_lanes(self):
        roles = [1, 1, 3, 4, None, 1, 2, 3, None, 5]
        a, b = expected_matchups(self.heroes, roles)
        self.assertEqual(a, (None, ['duplicateRole', 'missingRole']))
        self.assertIsNotNone(b[0])
        a, b = observed_matchups(self.heroes, [1, 1, 3, 3, 1] + self.codes[5:])
        self.assertEqual(a, (None, 'non2v2'))
        self.assertIsNotNone(b[0])
        for bad in (None, True, 0, 5):
            self.assertEqual(observed_matchups(self.heroes, [bad, *self.codes[1:]]), [(None, 'missingCodes')] * 2)

    def test_exclude_unknown_series_self_recent_sibling_and_late_receipt(self):
        cutoff = 2 * WINDOW_US
        source = dict(seriesId='old', isPro=True, receiptSha256='sha', startedAtUs=str(cutoff-WINDOW_US),
                      completedAtUs=str(cutoff-2), fetchedAtUs=str(cutoff-1),
                      players=[dict(slot=s, heroId=h) for s, h in zip(SLOTS, self.heroes, strict=True)])
        history = {str(i): source | changes for i, changes in enumerate([
            {}, {}, {'seriesId': None}, {'seriesId': 'target'}, {'fetchedAtUs': str(cutoff)},
            {'startedAtUs': str(cutoff-WINDOW_US-1)}, {'completedAtUs': str(cutoff), 'fetchedAtUs': str(cutoff)}], 1)}
        extra = {mid: dict(sha='sha', lanes=self.codes) for mid in history}
        indexed, _, counts = history_sources({}, history, extra)
        records = indexed[((11, 15), (23, 24))]
        self.assertEqual(counts['unknownSeriesMaps'], 1)
        self.assertEqual(prior_maps(records, '1', 'target', cutoff, False), ['2', '5'])
        self.assertEqual(prior_maps(records, '1', 'target', cutoff, True), ['2'])
        with self.assertRaises(ValueError):
            history_sources({}, history, extra | {'1': dict(sha='changed', lanes=self.codes)})
