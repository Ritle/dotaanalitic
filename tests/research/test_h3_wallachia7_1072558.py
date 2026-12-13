import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_wallachia7_1072558 import timely_donors


class WallachiaHistoryTest(unittest.TestCase):
    def test_build_series_and_both_clocks_filter_each_target(self):
        source = dict(matchId='1', seriesId='10', isPro=True, startedAtUs='1000000', completedAtUs='2000000')
        target = dict(matchId='2', seriesId='11', startedAtUs='5000000')
        builds = {'1': '6719', '2': '6719'}
        clocks = {'1': dict(parsedDateTime=3, statsDateTime=4)}
        self.assertEqual(timely_donors([source], target, builds, clocks), ['1'])
        self.assertEqual(timely_donors([source], dict(target, startedAtUs='4000000'), builds, clocks), [])
        self.assertEqual(timely_donors([source], target, {**builds, '1': '6723'}, clocks), [])
        self.assertEqual(timely_donors([source], dict(target, seriesId='10'), builds, clocks), [])
        self.assertEqual(timely_donors([source], target, builds, {}), [])
