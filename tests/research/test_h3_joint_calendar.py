import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_joint_calendar import (
    EVIDENCE, LEAGUES, REPORT_SHA, SECOND, SIDES, SLOTS, alternatives, inside, projection, query,
    read_pinned, reconcile, subtract_ranges,
)


def row(**overrides):
    data = dict(match_id='10', series_id='20', leagueid='31', tier='professional', game_mode=2,
                start_time=100, duration=20, lobby_type=1, slots=SLOTS, heroes=list(range(1, 11)))
    return {**data, **overrides}


def draft(mid, sid, start=100, **changes):
    return projection(row(match_id=mid, series_id=sid, start_time=start, **changes))


class CalendarTests(unittest.TestCase):
    def test_subtraction_and_half_open_boundaries(self):
        intervals = [[10, 40], [45, 50], [55, 60]]
        cached = [[20, 25], [35, 45], [45, 55], [12, 21], [5, 10]]
        missing = subtract_ranges(intervals, cached)
        self.assertEqual(missing, [[10, 12], [25, 35], [55, 60]])
        for t in range(65):
            self.assertEqual(inside(t, missing), inside(t, intervals) and not inside(t, cached))
        self.assertEqual(subtract_ranges(intervals, intervals), [])
        with self.assertRaises(ValueError):
            subtract_ranges(intervals, [[21, 20]])
        with self.assertRaises(ValueError):
            query([])

    def test_all_tiers_in_calendar_no_labels_or_player_ids(self):
        sql = query([[10, 15], [20, 25]])
        self.assertIn('m.leagueid>0', sql)
        self.assertIn('m.leagueid NOT IN (19785,19719)', sql)
        self.assertIn('m.start_time>=10 AND m.start_time<15', sql)
        self.assertNotRegex(sql, r'account_id|radiant_win|kills|tier IN')
        projected = projection(row(account_id='test', radiant_win=True))
        self.assertNotIn('account_id', projected)
        self.assertNotIn('radiant_win', projected)
        self.assertEqual(set(projected['players'][0]), {'slot', 'heroId'})

    def test_external_draft_requires_exact_slots_unique_heroes_and_pro_evidence(self):
        for changes in (dict(leagueid=LEAGUES[0]), dict(series_id='0'), dict(series_id=None), dict(tier=None),
                        dict(game_mode=1), dict(lobby_type=0), dict(duration=0), dict(heroes=[1] * 10),
                        dict(slots=SLOTS[::-1]), dict(heroes=list(range(10))), dict(heroes=None)):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                projection(row(**changes))

    def test_absent_provider_series_is_only_a_control(self):
        game = row(leagueid=LEAGUES[0], heroes=None, slots=None, series_id=None)
        expected = {'10': (LEAGUES[0], None, 100, 20)}
        membership = {'10': (LEAGUES[0], '20')}
        args = expected, membership, [[100, 150]]
        other = row(match_id='11', series_id='21')
        self.assertEqual(reconcile([game, other], *args), ([other], {'10': '20'}))
        for rows in ([other], [game, game], [game, dict(other, series_id='20')], [row()],
                     [dict(game, duration=21)], [game, dict(other, start_time=150)]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                reconcile(rows, *args)

    def test_distinct_builds_cannot_fill_different_sides_of_one_map(self):
        target = draft('3', '30', 300)
        pool = {'1': draft('1', '10', heroes=[1, 2, 11, 12, 13, 6, 14, 15, 16, 17]),
                '2': draft('2', '20', heroes=[1, 11, 12, 13, 14, 6, 7, 15, 16, 17])}
        options = {'1': {'a'}, '2': {'b'}, '3': {'a', 'b'}}
        result = alternatives(target, 200 * SECOND, pool, options, {}, {})
        self.assertEqual(result['a']['remaining'], ['direAlly'])
        self.assertEqual(result['b']['remaining'], ['radiantAlly'])
        options['2'].add('a')
        updated = alternatives(target, 200 * SECOND, pool, options, {}, {'2'})
        self.assertEqual(updated['a']['remaining'], [])
        self.assertEqual(updated['a']['archiveGaps'], ['direAlly'])
        self.assertEqual(updated['a']['externalMatches'], {'2': ['direAlly', 'opposing']})

    def test_first_map_cutoff_including_clock_equality_and_self_series(self):
        target = draft('3', '30', 300)
        options = {'1': {'a'}, '3': {'a'}}
        for source, clock in [(draft('1', '10', 180), {}), (draft('1', '30'), {}),
                              (draft('1', '10'), {'1': dict(statsDateTime=200, parsedDateTime=199)}),
                              (draft('1', '10'), {'1': dict(statsDateTime=199, parsedDateTime=200)})]:
            result = alternatives(target, 200 * SECOND, {'1': source}, options, clock, {'1'})
            self.assertEqual(result['a']['remaining'], sorted(SIDES))
        timely = {'1': dict(parsedDateTime=199, statsDateTime=199)}
        result = alternatives(target, 200 * SECOND, {'1': draft('1', '10', 179)}, options, timely, set())
        self.assertEqual(result['a']['remaining'], [])

    def test_pinned_inventory_exclusions_and_best_case(self):
        path = EVIDENCE / 's3-04-h3-joint-calendar.json'
        report = read_pinned(path, REPORT_SHA)
        cases, leagues = report['series'], report['leagues']
        self.assertEqual(len(cases), 30)
        self.assertNotIn('1120991', cases)
        self.assertEqual(len({mid for c in cases.values() for mid in c['mapIds']}), 72)
        self.assertEqual([(leagues[k]['series'], leagues[k]['maps'], leagues[k]['fullyCachedSeries'])
                          for k in LEAGUES], [(18, 41, 12), (12, 31, 4)])
        self.assertEqual(sum(len(x['controlIds']) for x in leagues.values()), 60)
        self.assertEqual(sum(report['rowsPerRequestedRange']), report['calendarRows'])
        self.assertEqual(report['missingProviderSeries'], {'8955197224': '1132142'})
        self.assertEqual(list(report['externalDrafts']), ['8954038843'])
        draft_row = report['externalDrafts']['8954038843']
        for field in ('registeredMap', 'registeredSeries', 'usedForCalibration'):
            self.assertIs(draft_row[field], False)
        self.assertEqual({sid for sid, v in cases.items() if v['minimumGapsBefore'] > v['minimumGapsWithExternal']},
                         {'1132388'})
        changed = cases['1132388']
        self.assertEqual((changed['minimumGapsBefore'], changed['minimumGapsWithExternal']), (5, 4))
        self.assertEqual(changed['byBuild']['8957364447']['6907']['externalMatches'], {'8954038843': ['direAlly']})
        self.assertEqual({s for s, v in cases.items() if v['minimumGapsWithExternal'] == 1},
                         {'1130328', '1130567', '1130622'})
        self.assertTrue(all(v['minimumGapsWithExternal'] > 0 and v['status'] == 'needs_metadata'
                            for v in cases.values()))
        self.assertEqual(report['verifiedCommon'], dict(maps=46, wholeSeries=23))
        self.assertEqual((report['wholeSeriesLeads'], report['replayReviewIds'], report['calibrationMapsAdded']),
                         ([], [], 0))
        for flag in ('completeProviderCoverageEstablished', 'externalBuildsAndClocksVerified',
                     'trainingPerformed', 'targetOutcomesIncluded', 'independentEvaluation', 'deployable'):
            self.assertIs(report[flag], False)
        self.assertNotRegex(path.read_text(encoding='utf-8'), r'(?i)account_?id|radiant_?win|steam_?id|player_?id')


if __name__ == '__main__':
    unittest.main()
