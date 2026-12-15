import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from freeze_h3_1065960_training_revision import SERIES_KEY, TARGET_IDS, check_boundaries


class TrainingRevisionBoundariesTest(unittest.TestCase):
    def setUp(self):
        self.additions = [self.row(mid, SERIES_KEY, 'train') for mid in TARGET_IDS]
        self.external = [{'matchId': '12', 'nativeSeriesId': '8'}, {'matchId': '13', 'nativeSeriesId': '9'}]
        self.h2 = {'independentTest': False, 'syntheticOnly': False, 'rows': [
            *self.additions, self.row('1', '["opendota","1"]', 'train'),
            self.row('2', '["opendota","2"]', 'calibration'),
        ]}
        self.windows = {'future': {'fromInclusive': '2027-01-08T00:00:00Z'}}

    @staticmethod
    def row(mid, series, window):
        return {'matchId': mid, 'seriesKey': series, 'nominalWindow': window, 'pairedEligible': True,
                'startedAt': '2026-02-18T18:29:00Z'}

    def guard(self):
        return check_boundaries(self.h2, {'1'}, self.additions, self.external, self.windows)

    def test_pins_existing_development_folds_and_enrolls_no_independent_targets(self):
        result = self.guard()
        self.assertEqual(result['protectedDevelopmentMapCount'], 1)
        self.assertEqual(result['seriesOverlap'], 0)
        self.assertEqual(result['independentTargetsAdded'], 0)

    def test_rejects_part_of_a_series_and_foreign_fold(self):
        with self.assertRaisesRegex(ValueError, 'Incomplete or split'):
            check_boundaries(self.h2, {'1'}, self.additions[:1], self.external, self.windows)
        self.additions[1]['nominalWindow'] = 'validation'
        with self.assertRaisesRegex(ValueError, 'Incomplete or split'):
            self.guard()

    def test_rejects_external_source_alias_in_the_target_ledger(self):
        self.h2['rows'].append(self.row('4', '["opendota","8"]', 'validation'))
        with self.assertRaisesRegex(ValueError, 'already enrolled'):
            self.guard()

    def test_rejects_shared_prior_series_and_future_window_boundary(self):
        self.h2['rows'][-1]['seriesKey'] = '["opendota","1"]'
        with self.assertRaisesRegex(ValueError, 'folds overlap'):
            self.guard()
        self.h2['rows'][-1]['seriesKey'] = '["opendota","2"]'
        self.windows['future']['fromInclusive'] = '2026-02-18T18:29:00Z'
        with self.assertRaisesRegex(ValueError, 'overlaps an independent window'):
            self.guard()
