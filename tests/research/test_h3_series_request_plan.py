import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from plan_h3_series_requests import donor_options, event_batch, expected_build, request_set


def game(mid, series, start):
    return dict(matchId=mid, seriesId=series, isPro=True, startedAtUs=start * 10**6,
                completedAtUs=(start + 1) * 10**6,
                players=[dict(slot=slot, heroId=n + 1, kills=0)
                         for n, slot in enumerate([0,1,2,3,4,128,129,130,131,132])])


class SeriesRequestPlanTest(unittest.TestCase):
    def test_headers_override_dated_and_nearest_hypotheses(self):
        starts = {'1':10, '2':20, '3':30}
        builds = {'1':'A', '3':'B'}
        self.assertEqual(expected_build('1', starts, builds, builds, {'1':'B'}), 'A')
        self.assertEqual(expected_build('2', starts, builds, builds, {'2':'B'}), 'B')
        self.assertEqual(expected_build('2', starts, builds, builds, {}), 'A')
        self.assertIsNone(expected_build('2', starts, builds, [], {}))

    def test_source_at_cutoff_and_target_series_do_not_supply_history(self):
        target = game('9', 's2', 30)
        donors = [game('1', 's1', 10), game('2', 's2', 12), game('3', 's3', 29)]
        clocks = {'1':dict(parsedDateTime=29, statsDateTime=30)}
        self.assertEqual(donor_options(target, donors, clocks, {'1':'A'}, 'A'), ([], set()))
        self.assertEqual(donor_options(target, donors, {}, {}, None), ([], {'1'}))
        clocks['1']['statsDateTime'] = 29
        self.assertEqual(donor_options(target, donors, clocks, {'1':'A'}, 'A'), (['1'], set()))

    def test_shared_donor_costs_one_header_and_one_clock_across_series(self):
        maps = {m['matchId']: m for m in (game('1','history',10), game('2','series2',30), game('3','series3',40))}
        groups = [dict(series=m['seriesId'], targets=[mid], pending=[mid], options={mid:{'1'}},
                       confirmed={mid:[]}) for mid,m in maps.items() if mid != '1']
        batch = event_batch(groups, {}, {}, {i:m['startedAtUs'] for i,m in maps.items()}, maps)
        self.assertEqual(batch['headerIds'], ['1','2','3'])
        self.assertEqual(batch['clockIds'], ['1'])
        self.assertEqual(batch['savedDuplicateRequests'], 2)
        self.assertEqual(batch['reusedHistory'], {'1':['2','3']})
        self.assertEqual(request_set(['1'], ['1'], {'1':'A'}, {}), {('clock','1')})

    def test_expanded_batch_keeps_the_default_order_and_deduplicates_history(self):
        source = game('1', 'history', 10)
        targets = [game(str(i), f'series{i}', 20 + i) for i in range(2, 7)]
        maps = {m['matchId']: m for m in [source, *targets]}
        starts = {mid: m['startedAtUs'] for mid, m in maps.items()}
        groups = [dict(series=m['seriesId'], targets=[mid], pending=[mid],
                       options={mid: {'1'}}, confirmed={mid: []})
                  for mid, m in maps.items() if mid != '1']

        default = event_batch(groups, {}, {}, starts, maps)
        full = event_batch(groups, {}, {}, starts, maps, batch_size=len(groups))
        self.assertEqual(len(default['batch']), 3)
        self.assertEqual(full['batch'][:3], default['batch'])
        self.assertEqual(full['remainingSeries'], [])
        self.assertEqual(full['clockIds'], ['1'])
        self.assertEqual(full['headerIds'], list(maps))
        with self.assertRaisesRegex(ValueError, 'Invalid series batch size'):
            event_batch(groups, {}, {}, starts, maps, batch_size=0)
