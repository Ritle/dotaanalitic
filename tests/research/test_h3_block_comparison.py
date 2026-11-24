import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from compare_h3_blocks import bind_subset, metrics, objective_fields


def score(series):
    return dict(seriesKey=series, startedAt='t', teamASide='dire', h2Inputs=[1, 0], won=True,
                baselineCal=.6, augmentedCal=.65, nonzero=False)


class BlockComparison(unittest.TestCase):
    def test_overlap_must_preserve_whole_series_and_baseline(self):
        base = {'1': score('a'), '2': score('a'), '3': score('b')}
        bind_subset(base, {'3': score('b')})
        for subset in ({'1': score('a')}, {'4': score('b')}, {'3': score('b') | {'teamASide': 'radiant'}},
                       {'3': score('b') | {'baselineCal': .61}}):
            with self.assertRaises(ValueError):
                bind_subset(base, subset)

    def test_zero_extra_input_keeps_original_probability_and_map_weight(self):
        block = {'1': score('a'), '2': score('a') | {'won': False, 'augmentedCal': .45, 'nonzero': True}}
        result = metrics(block, ['1', '2'])
        self.assertEqual(result['mapsWithNonzeroExtraInput'], 1)
        self.assertEqual(result['baselineCal']['correct'], 1)
        self.assertEqual(result['augmentedCal']['correct'], 2)
        self.assertAlmostEqual(result['augmentedCal']['brier'], (.35**2 + .45**2)/2)

    def test_missing_log_and_log_without_qualified_event_remain_distinct(self):
        event = dict(type='building_kill', key='npc_dota_goodguys_tower1_top', time=500)
        def probe(*events):
            return objective_fields(dict(duration=1200, objectives=list(events)))
        self.assertFalse(objective_fields(None)['logPresent'])
        self.assertFalse(objective_fields({'objectives': None})['logPresent'])
        self.assertTrue(probe()['logPresent'])
        for changes in ({'key':'npc_dota_goodguys_tower2_top'}, {'time':1201}, {'time': True}, {'type':'kill'}):
            self.assertFalse(probe(event | changes)['timedTier1Tower'])
        result = probe(event, dict(type='CHAT_MESSAGE_ROSHAN_KILL', time=1100))
        self.assertTrue(result['timedTier1Tower'] and result['timedRoshan'])
