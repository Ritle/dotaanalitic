import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from plan_h3_series_requests import donor_options, event_batch, expected_build, rank_events, request_set
from plan_h3_dreamleague25_profile_gaps import series_trial
from review_h3_dreamleague25_6332 import clock_scope


def game(mid, series, start):
    return dict(matchId=mid, seriesId=series, isPro=True, startedAtUs=start * 10**6,
                completedAtUs=(start + 1) * 10**6,
                players=[dict(slot=slot, heroId=n + 1, kills=0)
                         for n, slot in enumerate([0,1,2,3,4,128,129,130,131,132])])


class SeriesRequestPlanTest(unittest.TestCase):
    def test_stratz_scope_requires_matching_targets_and_early_draft_coverage(self):
        targets = [game('9', 'target', 30), game('10', 'target', 40)]
        donors = [game('1', 'history1', 10), game('2', 'history2', 30)]
        builds = {'9': '6332', '10': '6332', '1': '6332', '2': '6332'}
        self.assertEqual(clock_scope(targets, donors, builds, {}), ['1', '2'])
        self.assertEqual(clock_scope(targets, donors, {**builds, '1': '6331'}, {}), [])
        self.assertEqual(clock_scope(targets, donors, {**builds, '10': '6331'}, {}), [])
        self.assertEqual(clock_scope(targets, [game('1', 'target', 10)], builds, {}), [])
        self.assertEqual(clock_scope(
            targets, donors, builds, {'1': dict(parsedDateTime=29, statsDateTime=30)}), [])

    def test_profile_gap_trial_can_combine_two_donors_without_using_late_history(self):
        earliest = game('9', 'target', 30)
        later = game('10', 'target', 40)
        radiant = game('1', 'history1', 10)
        dire_and_opposing = game('2', 'history2', 20)
        after_cutoff = game('3', 'history3', 25)
        clock_at_cutoff = game('4', 'history4', 15)
        after_cutoff['completedAtUs'] = earliest['startedAtUs']
        for row, heroes in (
            (radiant, [1, 2, 11, 12, 13, 14, 15, 16, 17, 18]),
            (dire_and_opposing, [3, 11, 12, 13, 14, 6, 7, 15, 16, 17]),
        ):
            for player, hero in zip(row['players'], heroes, strict=True):
                player['heroId'] = hero
        bounds, trial = series_trial(
            [earliest, later], [radiant, dire_and_opposing, after_cutoff, clock_at_cutoff],
            {'4': dict(parsedDateTime=29, statsDateTime=30)}, {'2': 'A', '10': 'A'}, 'A',
        )
        self.assertEqual(bounds[0]['historyIds'], ['1', '2'])
        self.assertTrue(all(bound['covered'] for bound in bounds))
        self.assertEqual(trial['candidateEarlyIds'], ['1', '2'])
        self.assertEqual(trial['headerIds'], ['1', '9'])
        self.assertEqual(trial['possibleClockIds'], ['1', '2'])

    def test_profile_gap_trial_requires_coverage_for_every_pending_map(self):
        earliest = game('9', 'target', 30)
        later = game('10', 'target', 40)
        for player in later['players']:
            player['heroId'] += 10
        bounds, trial = series_trial([earliest, later], [game('1', 'history', 10)], {}, {}, 'A')
        self.assertEqual([bound['covered'] for bound in bounds], [True, False])
        self.assertIsNone(trial)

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

    def test_verified_profile_opens_a_batch_without_overriding_existing_builds(self):
        games = [game('1', 'history', 10), game('2', 'target', 30)]
        sources = {
            'history': {'maps': games},
            'meta': [dict(matchId=m['matchId'], leagueId='1', seriesProvider='opendota',
                          sourceSeriesId=m['seriesId']) for m in games],
            'wallachia-full-client': {'revisions': [], 'maps': []},
        }
        series = '["opendota","target"]'
        base = {'maps': [dict(id='2', window='validation', series=series)]}
        catalogue = {'events': [dict(leagueId='1', name='Test event', providerLeagueId='2')]}
        builds = {'2': '6791'}
        profile = {i: dict(move_speed=300, attack_range=150) for i in range(1, 11)}
        args = (base, catalogue, sources, builds, {}, set())
        with patch('plan_h3_series_requests.exact_profiles', side_effect=lambda *_: {'6788': profile}):
            without, = rank_events(*args, windows=('validation',))
            self.assertEqual(without['excluded'], {'missingClientProfile': 1})
            with_profile, = rank_events(*args, windows=('validation',), verified_client_profiles={'6791': profile})
            batch, = with_profile['batches']
            self.assertEqual(batch['headerIds'], ['1'])
            self.assertEqual(batch['clockIds'], ['1'])
            with_duplicate, = rank_events(*args, windows=('validation',),
                                          verified_client_profiles={'6788': profile.copy(), '6791': profile})
            self.assertEqual(with_duplicate, with_profile)
            with self.assertRaisesRegex(ValueError, 'Conflicting client profile evidence'):
                rank_events(*args, windows=('validation',), verified_client_profiles={'6788': {}})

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
