import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_wallachia_three_series import development_shortfalls


class WallachiaCoverageTest(unittest.TestCase):
    def test_floors_use_whole_series_and_keep_each_window_separate(self):
        windows = {w:dict(after={'maps':30}, bracketAfter={'maps':n,'wholeSeries':1})
                   for w,n in [('train',3),('validation',2),('calibration',0),('development_test',5)]}
        floors = dict(trainMaps=4, validationMaps=2, calibrationMaps=3, developmentTestMaps=4, developmentTestSeries=2)
        result = development_shortfalls(windows, floors)
        self.assertEqual([v['missingMaps'] for v in result.values()], [1,0,3,0])
        self.assertEqual(result['development_test']['missingSeries'], 1)
