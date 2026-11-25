import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_dreamleague_two_series import changed_coverage, record_evidence


class DreamLeagueTwoSeriesTest(unittest.TestCase):
    def test_duplicate_evidence_is_idempotent_and_a_conflict_preserves_original(self):
        builds = {'1': '6790'}
        record_evidence(builds, '1', '6790')
        with self.assertRaises(ValueError):
            record_evidence(builds, '1', '6789')
        self.assertEqual(builds, {'1': '6790'})

    def test_only_a_previously_uncovered_map_is_new(self):
        ready = dict(series='A', window='validation', complete=True)
        missing = dict(ready, complete=False)
        before = {'1': ready, '2': missing, '3': missing}
        self.assertEqual(changed_coverage(before, dict(before, **{'2': ready})), ['2'])
        for invalid in ({'1': ready}, dict(before, **{'1': missing}),
                        dict(before, **{'2': dict(ready, series='B')}),
                        dict(before, **{'2': dict(ready, window='train')})):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                changed_coverage(before, invalid)
