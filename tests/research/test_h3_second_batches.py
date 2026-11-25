import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_second_batches import bracket_totals


class SecondBatchTest(unittest.TestCase):
    def test_only_a_fully_covered_exact_valve_series_enters_window_total(self):
        def row(series, complete):
            return dict(window='train', series=series, complete=complete)

        rows = {'1':row('a', True), '2':row('a', False), '3':row('b', True), '4':row('c', True)}
        membership = {k:dict(status='complete_map_list', sourceMapIds=ids)
                      for k, ids in [('a',['1','2']), ('b',['3','5']), ('c',['4'])]}
        self.assertEqual(bracket_totals(rows, membership)['train'], dict(series=['c'], wholeSeries=1, maps=1))
        rows['2']['complete'] = True
        self.assertEqual(bracket_totals(rows, membership)['train'], dict(series=['a','c'], wholeSeries=2, maps=3))
