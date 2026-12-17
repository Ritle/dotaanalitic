import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_cross_event import (
    EVIDENCE, LEAGUE, REPORT_SHA, SLOTS, TARGETS, inspect_external, query,
    read_pinned, reconcile, union_ranges,
)


def game(**changes):
    row = dict(match_id='10', series_id='2', leagueid='99', start_time=100, duration=20,
               tier='professional', lobby_type=1, game_mode=2, slots=SLOTS, heroes=list(range(1, 11)))
    return {**row, **changes}


class CrossEventTests(unittest.TestCase):
    def test_merge_for_request_keeps_per_series_cutoff(self):
        cases = {i: dict(startInclusive=a, endExclusive=b, heroIds=[1, 2, 11, 12, 13])
                 for i, (a, b) in enumerate([(100, 150), (100, 120), (180, 190), (115, 145)])}
        ranges = union_ranges(cases)
        self.assertEqual(ranges, [[100, 150], [180, 190]])
        self.assertEqual(query(ranges).count('m.start_time>='), 2)
        self.assertEqual(inspect_external(game(), '1', cases[0]), 'needs_exposure_build_and_clocks')
        self.assertEqual(inspect_external(game(), '1', cases[1]), 'not_finished_before_series')
        self.assertEqual(inspect_external(game(), '1', cases[2]), 'outside_window')
        with self.assertRaisesRegex(ValueError, 'Empty interval'):
            union_ranges({0: dict(startInclusive=1, endExclusive=1)})

    def test_ally_pair_must_share_a_side_on_the_earlier_map(self):
        def review(a, b):
            case = dict(startInclusive=100, endExclusive=150, heroIds=[a, b, 11, 12, 13])
            return inspect_external(game(), '1', case)
        self.assertEqual(review(1, 6), 'no_pair')
        self.assertEqual(review(6, 9), 'needs_exposure_build_and_clocks')
        self.assertEqual(review(5, 1), 'needs_exposure_build_and_clocks')

    def test_no_partial_or_self_history(self):
        case = dict(startInclusive=100, endExclusive=150, heroIds=[1, 2, 3, 4, 5])
        for reason, changes in [
            ('outside_window', [dict(start_time=99), dict(start_time=150)]),
            ('not_finished_before_series', [dict(duration=0), dict(duration=None), dict(duration=51)]),
            ('unverified_or_same_series', [dict(series_id=sid) for sid in (None, '0', '1')]),
            ('unverified_pro_or_mode', [dict(tier=None), dict(lobby_type=0), dict(game_mode=1)]),
            ('incomplete_draft', [dict(slots=SLOTS[:-1]), dict(slots=SLOTS[::-1]), dict(heroes=None),
                                  dict(heroes=[1] * 10), dict(heroes=list(range(10)))])
        ]:
            for update in changes:
                with self.subTest(update=update):
                    self.assertEqual(inspect_external(game(**update), '1', case), reason)
        with self.assertRaisesRegex(ValueError, 'Control'):
            inspect_external(game(leagueid=LEAGUE), '1', case)

    def test_missing_provider_series_and_absent_valve_opener_are_separate(self):
        bracket = dict(series_infos=[dict(series_id=2, match_ids=[10], start_time=100),
                                     dict(series_id=3, match_ids=[11], start_time=130)])
        row = game(leagueid=LEAGUE, series_id=None)
        other = game(match_id='12', series_id='4')
        control, leads, gaps = reconcile([row, other], {'10': (100, 20, None)}, bracket, [[100, 150]])
        self.assertEqual(control['10']['series_id'], None)
        self.assertEqual(leads, [other])
        self.assertEqual(gaps, dict(missingProviderSeries={'10': '2'}, missingValveOpeners={'11': '3'}))

    def test_partial_conflicting_and_duplicate_controls_stop_review(self):
        bracket = dict(series_infos=[dict(series_id=2, match_ids=[10], start_time=100)])
        row = game(leagueid=LEAGUE)
        for rows in ([], [row, row], [game()], [dict(row, duration=21)], [dict(row, start_time=150)]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                reconcile(rows, {'10': (100, 20, '2')}, bracket, [[100, 150]])
        with self.assertRaisesRegex(ValueError, 'Conflicting Valve'):
            reconcile([dict(row, series_id='3')], {'10': (100, 20, '3')}, bracket, [[100, 150]])
        with self.assertRaisesRegex(ValueError, 'Duplicate bracket'):
            reconcile([row], {'10': (100, 20, '2')}, dict(series_infos=bracket['series_infos'] * 2), [[100, 150]])

    def test_pinned_cross_event_review_preserves_exclusions_and_unknown_builds(self):
        path = EVIDENCE / 's3-04-h3-ewc-cross-event.json'
        report = read_pinned(path, REPORT_SHA)
        cases = report['series']
        self.assertEqual(cases.keys(), TARGETS)
        self.assertEqual(union_ranges(cases), report['ranges'])
        self.assertEqual(len(report['ranges']), 4)
        self.assertEqual({sid: c['controlMaps'] for sid, c in cases.items()},
                         {'1119018': 25, '1119733': 18, '1120911': 18, '1121211': 22, '1121968': 7})
        self.assertEqual({sid for sid, c in cases.items() if c['observedTargetBuild'] is None},
                         {'1119018', '1121968'})
        self.assertEqual({sid for sid, c in cases.items() if c['kind'] == 'direAlly'}, {'1120911'})
        self.assertEqual(cases['1119018']['missingSeriesIds'], ['8889789755'])
        self.assertEqual(cases['1119733']['missingOpeners'], ['8891124284'])
        for c in cases.values():
            self.assertEqual((len(set(c['heroIds'])), len(c['heroes']), c['possibleAllyPairs']), (5, 5, 10))
            self.assertEqual((c['status'], c['externalMaps'], c['reasons']), ('needs_metadata', 0, {}))
        self.assertEqual(len(set(report['controlIds'])), 72)
        self.assertEqual(report['distinctControlMaps'], report['frozenControlMaps'] + report['priorPageControlMaps']
                         - report['overlappingControls'] + len(report['standaloneControlIds']))
        self.assertEqual((report['distinctExternalMaps'], report['replayReviewIds']), (0, []))
        self.assertEqual(report['verifiedCommon'], dict(maps=46, wholeSeries=23))
        self.assertEqual((report['remainingMaps'], report['calibrationMapsAdded']), (4, 0))
        for flag in ('completeProviderCoverageEstablished', 'targetOutcomesIncluded', 'scoringPerformed',
                     'trainingPerformed', 'independentEvaluation', 'deployable'):
            self.assertIs(report[flag], False)
        self.assertNotRegex(path.read_text(encoding='utf-8'), r'(?i)account_?id|radiant_?win|steam_?id|player_?id')


if __name__ == '__main__':
    unittest.main()
