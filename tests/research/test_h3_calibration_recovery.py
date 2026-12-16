import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from audit_h3_expansion import inspect_history
from plan_h3_calibration_recovery import matching_single_sources
from review_h3_ti_calibration import matching_history
from review_h3_ti_1130974 import history_coverage


def game(mid, series, heroes, start):
    slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
    return dict(matchId=mid, seriesId=series, isPro=True, startedAtUs=str(start * 10**6),
                completedAtUs=str((start + 10) * 10**6),
                players=[dict(slot=slot, heroId=hero, kills=1) for slot, hero in zip(slots, heroes)])


class CalibrationRecoveryTest(unittest.TestCase):
    def setUp(self):
        heroes = list(range(1, 11))
        other_heroes = [1, 2, 11, 12, 13, 6, 7, 14, 15, 16]
        self.first = game('10', '1', heroes, 100)
        self.second = game('11', '1', other_heroes, 120)
        self.donor = game('20', '2', heroes, 60)
        self.gaps = [(self.first, '6852', []), (self.second, '6852', [])]
        self.cutoff = int(self.first['startedAtUs'])

    def test_one_map_must_fill_every_gap_and_have_the_same_build(self):
        partial = game('21', '3', [*range(21, 31)], 70)
        for builds, expected in (
            ({'20': '6852'}, [('20', ['processingTimes'])]),
            ({}, [('20', ['replayBuild', 'processingTimes'])]),
            ({'20': '6854'}, []),
        ):
            with self.subTest(builds=builds):
                results = matching_single_sources(self.gaps, [self.donor, partial], builds, {}, self.cutoff, 0)
                self.assertEqual([(row['matchId'], row['missingEvidence']) for row in results], expected)
        mixed = [self.gaps[0], (self.second, '6854', [])]
        self.assertEqual(matching_single_sources(mixed, [self.donor], {}, {}, self.cutoff, 0), [])

    def test_history_processed_at_first_map_start_cannot_cover_later_maps(self):
        clocks = {'20': {'parsedDateTime': 99, 'statsDateTime': 100}}
        timely, possible = inspect_history(self.first, [self.donor], clocks)
        self.assertEqual((timely, possible), ([], []))
        self.assertEqual(matching_single_sources(self.gaps, possible, {}, clocks, self.cutoff, 0), [])

    def test_archive_hint_only_affects_unverified_build_priority(self):
        clocks = {'20': {'parsedDateTime': 90, 'statsDateTime': 91}}
        before_archive = self.cutoff - 10**6
        unknown, = matching_single_sources(self.gaps, [self.donor], {}, clocks, self.cutoff, before_archive)
        self.assertTrue(unknown['beforeArchiveHint'])
        self.assertEqual(unknown['missingEvidence'], ['replayBuild'])
        known, = matching_single_sources(self.gaps, [self.donor], {'20': '6852'}, clocks, self.cutoff, before_archive)
        self.assertFalse(known['beforeArchiveHint'])
        self.assertEqual(known['missingEvidence'], [])

    def test_ti_history_requires_the_exact_observed_target_build(self):
        headers = {'1': {'serverBuild': '6902'}, '2': {'serverBuild': '6903'}, '3': {'serverBuild': None}}
        self.assertEqual(matching_history(['1', '2', '3'], headers, '6903'), ['2'])
        self.assertEqual(matching_history(['1', '2', '3'], headers, '6909'), [])
        with self.assertRaisesRegex(ValueError, 'Target build is unresolved'):
            matching_history(['3'], headers, None)

    def test_ti_history_drops_late_processing_even_if_draft_would_cover(self):
        others = [game(mid, '3', list(range(1, 11)), 65) for mid in ['21', '22']]
        evidence = {
            '20': {'parsedDateTime': 99, 'statsDateTime': 101, 'fetchedAt': 'later'},
            '21': {'parsedDateTime': 98, 'statsDateTime': 99, 'fetchedAt': 'later'},
        }
        result = history_coverage([self.first, self.second], [self.donor, *others], evidence)
        self.assertEqual(result['observed'], ['21'])
        self.assertEqual(result['possible'], ['21', '22'])
        self.assertTrue(result['targets']['11']['timely']['covered'])
        self.assertNotIn('20', result['targets']['11']['optimistic']['historyIds'])

    def test_ti_missing_pair_can_make_a_whole_series_unrecoverable(self):
        timely = game('21', '3', [1, 21, 22, 23, 24, 6, 7, 25, 26, 27], 65)
        donors = [timely, self.donor]
        evidence = {'21': {'parsedDateTime': 92, 'statsDateTime': 95}}
        possible = history_coverage([self.first, self.second], donors, evidence)
        self.assertTrue(all(row['optimistic']['covered'] for row in possible['targets'].values()))
        evidence['20'] = {'parsedDateTime': 99, 'statsDateTime': 101}
        verified = history_coverage([self.first, self.second], donors, evidence)
        self.assertEqual(verified['possible'], ['21'])
        self.assertFalse(verified['targets']['10']['optimistic']['covered'])
