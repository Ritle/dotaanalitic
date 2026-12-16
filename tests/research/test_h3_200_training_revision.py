import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from freeze_h3_200_training_revision import verify_scoped_history


class FinalTrainingHistoryTest(unittest.TestCase):
    def setUp(self):
        self.old = {'historyIds': ['11']}
        self.history = {'historyIds': ['11', '21'], 'covered': True}
        self.excluded = {'21', '22', '31', '41'}
        self.maps = {'11': {'isPro': True, 'completedAtUs': '99'}}

    def verify(self):
        verify_scoped_history(self.history, self.old, '21', self.excluded, self.maps, 100)

    def test_only_the_bound_donor_can_extend_prior_history(self):
        self.verify()
        self.history['historyIds'][-1] = '31'
        with self.assertRaisesRegex(ValueError, 'scoped history'):
            self.verify()

    def test_another_series_source_cannot_enter_inherited_history(self):
        self.old['historyIds'] = ['31']
        self.history['historyIds'] = ['31', '21']
        self.maps['31'] = dict(self.maps['11'])
        with self.assertRaisesRegex(ValueError, 'scoped history'):
            self.verify()

    def test_inherited_history_must_complete_strictly_before_series_cutoff(self):
        self.maps['11']['completedAtUs'] = '100'
        with self.assertRaisesRegex(ValueError, 'scoped history'):
            self.verify()

    def test_duplicate_bound_donor_is_rejected(self):
        self.old['historyIds'].append('21')
        self.history['historyIds'].append('21')
        with self.assertRaisesRegex(ValueError, 'scoped history'):
            self.verify()
