import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_blast6_headers import matching_donors


class BlastHistoryRequestTest(unittest.TestCase):
    def test_only_confirmed_matching_build_triggers_clock_request(self):
        groups = [dict(historyToVerify={'2': '1', '3': '2', '5': '4'})]
        builds = {'1': '6694', '2': '6694', '3': '6696'}
        self.assertEqual(matching_donors(groups, builds, ['1', '2', '4']), {'1'})
