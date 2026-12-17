from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_calendar_coverage import (
    EVIDENCE, ESSENCE, LIMIT, REPORT_SHA, START, calendar, catalogue, compare_series, league_summary,
    node_index, query, read_pinned, review_reserve, secondary_index,
)


def league(**changes):
    return {**dict(leagueid=ESSENCE, tier='professional', league_name='test', maps=2, total_maps=2,
                   games=[['1', '3', START, 10, 3, 1, 2], ['2', '3', START + 11, 10, 3, 1, 2]]), **changes}


def nodes():
    node = dict(series_id=3, matches=[dict(match_id='1'), dict(match_id='2')], has_started=True,
                is_completed=True, node_type=4)
    child = dict(node_group_id=6, name='', nodes=[node], node_groups=[])
    return [dict(node_group_id=1, name='', nodes=[], node_groups=[child])]


class CalendarCoverageTests(unittest.TestCase):
    def setUp(self):
        self.by_league, self.games = calendar([league()])
        self.node = node_index(nodes())['3']
        self.known = dict(openDotaSeriesIds=['3'], mapIds=['1', '2'])
        self.row = compare_series('3', ['1', '2'], self.games, ESSENCE, START, 3, self.node)

    def test_calendar_boundaries_totals_and_exact_string_ids(self):
        self.assertIn(f'm.start_time>={START} AND m.start_time<{LIMIT}', query())
        self.assertNotRegex(query(), 'radiant_win|winner|account_id|kills|player_matches')
        for change in (dict(total_maps=3), dict(maps=1), dict(leagueid=2)):
            with self.assertRaises(ValueError):
                calendar([league(**change)])
        for col, value in [(0, '1'), (0, 2), (2, START - 1), (2, LIMIT), (3, 0)]:
            data = league()
            data['games'][1][col] = value
            with self.subTest(value=value), self.assertRaises(ValueError):
                calendar([data])
        second = league(leagueid='100', games=[['4', '3', START, 10, 3, 1, 2]], maps=1, total_maps=3)
        with self.assertRaisesRegex(ValueError, 'crosses leagues'):
            calendar([league(total_maps=3), second])

    def test_unknown_series_is_never_repaired_by_inference(self):
        data = league(tier='excluded')
        data['games'][0][1] = None
        data['games'][1][1] = '0'
        _, games = calendar([data])
        report = league_summary(data, games, self.known)
        self.assertEqual((report['identifiedSeries'], report['missingSeries'], report['finishedProLobbyCMWithSeries']),
                         (0, 2, 0))
        result = compare_series('3', ['1', '2'], games, ESSENCE, START, 3, self.node)
        self.assertEqual(result['missingOpenDotaSeries'], ['1', '2'])
        self.assertIsNone(games['1']['series'])

    def test_missing_map_is_distinct_from_missing_node_and_conflict(self):
        one = {'1': self.games['1']}
        r = compare_series('3', ['1', '2'], one, ESSENCE, START, 3, None)
        self.assertIsNone(r['nodeGroupId'])
        self.assertEqual(r['absentFromOpenDota'], ['2'])
        self.assertEqual(self.row['nodeGroupId'], '6')
        self.assertIsNone(self.row['nodeName'])
        for changes in (dict(league='22'), dict(series='4'), dict(start=START + 1), dict(seriesType=1)):
            with self.assertRaises(ValueError):
                compare_series('3', ['1', '2'], {'1': dict(one['1'], **changes)}, ESSENCE, START, 3, None)
        with self.assertRaisesRegex(ValueError, 'node order'):
            compare_series('3', ['2', '1'], self.games, ESSENCE, START, 3, self.node)
        with self.assertRaisesRegex(ValueError, 'Duplicate'):
            node_index(nodes() * 2)
        data = nodes()
        data[0]['node_groups'][0]['nodes'][0]['is_completed'] = False
        with self.assertRaisesRegex(ValueError, 'Incomplete'):
            node_index(data)

    def test_reserve_requires_complete_exposure_nodes_and_separate_clocks(self):
        def status(row=self.row, known=self.known, splits=None, h2=None):
            return review_reserve(row, '3', self.games, known, splits or {}, h2 or {})['status']
        self.assertEqual(status(), 'check_history')
        self.assertEqual(status(dict(self.row, nodeGroupId=None)), 'missing_node')
        self.assertEqual(status(known=dict(self.known, mapIds=['1'])), 'outside_exposure')
        self.assertEqual(status(splits={'test': ({'2'}, set())}), 'protected')
        self.assertEqual(status(splits={'test': (set(), {'opendota:3'})}), 'protected')
        self.assertEqual(status(dict(self.row, missingOpenDotaSeries=['2'])), 'incomplete_identity')
        with self.assertRaisesRegex(ValueError, 'H2 identity'):
            status(h2={'1': dict(seriesKey='["opendota","4"]', nominalWindow='calibration')})
        self.games['2']['start'] = self.games['1']['end']
        self.assertEqual(status(), 'timing_or_mode_gap')
        self.games['2']['start'] += 1
        self.games['2']['end'] = LIMIT
        self.assertEqual(status(), 'timing_or_mode_gap')

    def test_secondary_conflicts_are_listed_without_editing_primary(self):
        other = {ESSENCE: dict(name='test', observedGroups=[dict(mapIds=['1', '5'], seriesId='4')],
                               secondaryWindowMaps=2)}
        r = secondary_index(other, self.games)[ESSENCE]
        self.assertEqual((r['shared'], r['onlySecondary']), (1, 1))
        self.assertEqual(r['seriesDifferences'], {'1': dict(secondary='4', openDota='3')})
        self.assertEqual(self.games['1']['series'], '3')
        other[ESSENCE]['observedGroups'][0]['mapIds'].append('1')
        with self.assertRaisesRegex(ValueError, 'Duplicate secondary'):
            secondary_index(other, self.games)

    def test_calendar_keeps_carry_over_and_does_not_promote_provider_tier(self):
        def stage(i, start='2026-06-30', end='2026-07-02'):
            return dict(id=i, league='test', edition='test', editionId=i, name='test', tier='s',
                        beginAt=start + 'T00:00:00Z', endAt=end + 'T00:00:00Z')
        annual = dict(format='pandascore-annual-team-link-audit-v1', year=2026,
                      source='https://api.pandascore.co/dota2/tournaments',
                      stages=[stage(k) for k in ('10728', '10828', '10832', '999')]
                      + [stage('1', end='2026-07-01'), stage('2', '2026-09-01', '2026-09-03')])
        rows = [dict(openDotaLeagueId=k, start='2026-06-30', end='2026-07-01')
                for k in ('19785', '19719', ESSENCE)]
        stages, entries = catalogue(annual, dict(rows=rows), dict(archivedTier1CalendarMatches=rows))
        self.assertEqual(set(stages), {'10728', '10828', '10832', '999'})
        self.assertEqual(len(entries), 3)
        annual['stages'].append(stage('999'))
        with self.assertRaisesRegex(ValueError, 'Invalid stage'):
            catalogue(annual, dict(rows=rows), dict(archivedTier1CalendarMatches=rows))

    def test_frozen_calendar_and_1win_reserve(self):
        path = EVIDENCE / 's3-04-h3-calendar-coverage.json'
        report = read_pinned(path, REPORT_SHA)
        self.assertEqual(len(report['leagues']), 14)
        self.assertEqual(sum(r['maps'] for r in report['leagues'].values()), 1095)
        self.assertEqual(len(report['pandaStages']), 22)
        self.assertEqual(sum(map(len, report['pandaStages'].values())), 46)
        self.assertEqual({k for k, v in report['leagues'].items() if v['inReference']}, {'19719', '19785', '20009'})
        native = report['valve'].values()
        self.assertEqual([sum(v[k] for v in native) for k in ('series', 'maps', 'sharedMaps')], [167, 370, 364])
        self.assertTrue(all(not v['additionalOpenDotaIds'] and not v['absentButRegistered'] for v in native))
        self.assertEqual(sum(len(v['missingOpenDotaSeries']) for v in native), 4)
        self.assertEqual(sum(v['onlySecondary'] for v in report['secondaryByFinish'].values()), 195)
        self.assertEqual(len(report['secondaryByFinish']['20026']['seriesDifferences']), 2)
        self.assertEqual(len(report['previouslyReviewed1win']), 17)
        self.assertEqual(len(report['other1win']), 11)
        self.assertEqual(report['nextHistoryChecks'], ['1126732'])
        self.assertEqual(report['other1win']['1126732']['missingFromH2'], ['8925659440', '8925788830'])
        self.assertEqual({s for s, v in report['other1win'].items() if v['status'] == 'missing_node'},
                         {'1125737', '1126442', '1126597'})
        self.assertEqual(report['verifiedCommon'], dict(maps=46, wholeSeries=23))
        self.assertEqual((report['calibrationMapsAdded'], report['remainingMaps']), (0, 4))
        for flag in ('completeProviderCoverageEstablished', 'referenceComplete', 'targetOutcomesIncluded',
                     'trainingPerformed', 'scoringPerformed', 'independentEvaluation', 'deployable'):
            self.assertIs(report[flag], False)
        self.assertNotRegex(path.read_text(encoding='utf-8'), r'(?i)account_?id|radiant_?win|steam_?id|winner|player_?id')


if __name__ == '__main__':
    unittest.main()
