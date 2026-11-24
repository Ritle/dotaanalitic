import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from audit_h3_first_tower import classify, project, prior_counts, WINDOW_US


def raw(events, radiant=2046, dire=2039):
    return {'objectives': [dict(type='building_kill', key='npc_dota_' + key, time=t) for key, t in events],
            'duration': 1800, 'tower_status_radiant': radiant, 'tower_status_dire': dire}


class FirstTower(unittest.TestCase):
    def test_order_owner_and_mask(self):
        self.assertEqual(classify(project(raw([('badguys_tower1_mid', 900), ('goodguys_tower1_top', 500)]))),
                         ('known', 500, 'radiant'))
        self.assertEqual(classify(project(raw([('badguys_tower1_mid', 500), ('goodguys_tower1_top', 501)]))),
                         ('known', 500, 'dire'))
        self.assertEqual(classify(project(raw([('badguys_tower1_mid', 500)])))[0], 'end_state_mismatch')

    def test_ties_missing_logs_and_no_loss(self):
        tie = raw([('badguys_tower1_mid', 600), ('goodguys_tower1_top', 600)])
        self.assertEqual(classify(project(tie)), ('simultaneous_sides', 600, None))
        same_side = raw([('goodguys_tower1_top', 600), ('goodguys_tower1_bot', 600)], 1982, 2047)
        self.assertEqual(classify(project(same_side)), ('known', 600, 'radiant'))
        self.assertEqual(classify(project(None))[0], 'missing_receipt')
        self.assertEqual(classify(project(tie | {'objectives': None}))[0], 'missing_log')
        self.assertEqual(classify(project(raw([], 2047, 2047)))[0], 'no_loss')
        self.assertEqual(classify(project(raw([], 2047, None)))[0], 'missing_end_state')

    def test_duplicate_and_invalid_seconds(self):
        key = 'goodguys_tower1_top'
        for times, reason in [([400, 400], 'duplicate_tower'), ([300, 500], 'duplicate_tower'),
                              ([True], 'invalid_time'), ([1801], 'invalid_time')]:
            self.assertEqual(classify(project(raw([(key, t) for t in times], 2046, 2047)))[0], reason)

    def test_other_series_strict_clocks_and_native_side(self):
        cutoff = WINDOW_US + 1000
        def past(start=1000, end=cutoff-5, fetched=cutoff-1, series='s', side='radiant'):
            return (start, end, fetched, series, side == 'radiant')
        rows = [past(), past(fetched=cutoff, side='dire'), past(start=999), past(end=cutoff),
                past(series='target'), past(series=None)]
        self.assertEqual(prior_counts(rows, cutoff, 'target'), (2, 1, 1, 1))
