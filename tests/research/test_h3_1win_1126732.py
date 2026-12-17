"""Synthetic edge cases and the pinned, anonymised BO2 audit."""
from pathlib import Path
import json
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import review_h3_1win_1126732 as audit

EVIDENCE = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


class TwoMapReadiness(unittest.TestCase):
    def setUp(self):
        start = audit.CUTOFF - 90
        self.leagues = {'1':dict(tier='professional'), '2':dict(tier='excluded')}
        self.game = dict(league='1', series='22', start=start, end=start+60, lobby=1, mode=2)
        self.row = dict(id='99', league='1', tier='professional', start_time=start, duration=60,
                        players=[[k, str(1000+k)] for k in reversed(audit.SLOTS)])
        self.draft = dict(matchId='99', seriesId='22', leagueId='1', isPro=True,
                          startedAtUs=str(start * 10**6), completedAtUs=str((start+60) * 10**6),
                          players=[dict(slot=k, heroId=i+1) for i,k in enumerate(audit.SLOTS)])

    def test_native_slots_not_response_order(self):
        self.draft['players'].reverse()
        result = audit.bind_accounts(self.row, self.draft)
        self.assertEqual(result[0], dict(slot=0, heroId=1, accountId='1000'))
        self.assertEqual(result[5], dict(slot=128, heroId=6, accountId='1128'))

    def test_ambiguous_lineup_or_changed_map_rejected(self):
        pairs = self.row['players']
        for values in (pairs[:-1], pairs[:-1]+[[1,'1000']], pairs[:-1]+[[0,'1001']],
                       pairs[:-1]+[[0,'4294967295']], pairs[:-1]+[[0,None]]):
            with self.subTest(values=values), self.assertRaises(ValueError):
                audit.bind_accounts(dict(self.row, players=values), self.draft)
        for override in (dict(id='100'), dict(league='3'), dict(duration=59), dict(tier='excluded')):
            with self.assertRaises(ValueError):
                audit.bind_accounts(dict(self.row, **override), self.draft)

    def test_team_binding_survives_side_swap_and_detects_conflict(self):
        rows = {'1':dict(self.row, radiant='11', dire='12'), '2':dict(self.row, radiant='12', dire='11')}
        a = dict(pairedEligible=True, teamASide='dire', teamAId='2', teamBId='11',
                 startedAt='2026-08-02T11:21:59Z')
        b = dict(a, teamASide='radiant')
        teams = {'11','12'}
        anchors = audit.bind_teams(rows, {'1':a,'2':b}, teams)
        self.assertEqual(anchors, {'12':'2','11':'11'})
        with self.assertRaisesRegex(ValueError, 'conflict'):
            audit.bind_teams(rows, {'1':a,'2':a}, teams)
        with self.assertRaisesRegex(ValueError, 'Missing'):
            audit.bind_teams(rows, {'1':dict(a, pairedEligible=False)}, teams)

    def test_entire_series_and_equal_finish_excluded(self):
        cases = [dict(end=audit.CUTOFF), dict(series=audit.SID), dict(league='2'), dict(lobby=0),
                 dict(mode=1), dict(start=audit.CUTOFF-96*3600-1)]
        games = {str(i):dict(self.game, **c) for i,c in enumerate(cases)}
        games['99'] = self.game
        self.assertEqual(audit.history_calendar(self.leagues, games), {'99':self.game})

    def test_partial_supplement_and_wrong_series_are_not_silently_admitted(self):
        row = dict(match_id='99', series_id='22', leagueid='1', start_time=self.game['start'], duration=60,
                   slots=audit.SLOTS, heroes=list(range(1,11)), tier='professional', lobby_type=1, game_mode=2)

        def replay(rows):
            body = json.dumps(dict(rows=[dict(r, total=len(rows)) for r in rows], rowCount=len(rows),
                                   command='SELECT', err=None))
            receipt = dict(query=audit.earlier_query(['99']), body=body, sha256=audit.digest(body.encode()))
            return audit.history_pool(self.leagues, {'99':self.game}, {}, {}, receipt)
        self.assertEqual(replay([row]), {'99':self.draft})
        for rows in ([], [row,row], [dict(row, series_id='23')], [dict(row, heroes=[1]*10)],
                     [dict(row, lobby_type=0)], [dict(row, duration=72)]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                replay(rows)

    def test_only_bounded_numeric_ids_in_supplement_query(self):
        for bad in ([], ['1','1'], ['0'], ['1)'], ['2.0'], [str(i+1) for i in range(24)]):
            with self.assertRaises(ValueError):
                audit.earlier_query(bad)
        self.assertIn('IN (123,456)', audit.earlier_query(['456','123']))

    def test_recovered_inputs_do_not_admit_a_partial_series(self):
        report = audit.read_pinned(EVIDENCE / 's3-04-h3-1win-1126732.json', audit.REPORT_SHA)
        first, second = [report['h2']['rows'][mid] for mid in audit.IDS]
        self.assertEqual([first['teamASide'],second['teamASide']], ['dire','radiant'])
        self.assertEqual(first['eloHistorySha256'], second['eloHistorySha256'])
        self.assertEqual(first['coverage']['minimumPlayerMaps'], 10)
        self.assertEqual(first['inputs']['eloLogit'], second['inputs']['eloLogit'])
        self.assertEqual([first['practiceMaps'],second['practiceMaps']], [14,17])
        history = report['history']
        self.assertEqual((history['earlierMaps'],history['planningMaps'],report['extraDraftRows']), (85,42,23))
        self.assertEqual(history['mandatoryGap']['status'], 'processing_gap')
        self.assertEqual(len(history['earlierMatches']), 7)
        self.assertEqual(len(history['lateClocks']), 3)
        for clock in history['lateClocks'].values():
            self.assertTrue(all(clock[k] > audit.CUTOFF for k in ('parsedDateTime','statsDateTime')))
        self.assertFalse(history['targetBuildVerified'] or history['fullWindowRuledOut'])
        self.assertEqual(report['verifiedCommon'], dict(maps=46, wholeSeries=23))
        self.assertEqual(report['calibrationMapsAdded'], 0)
        self.assertFalse(any(report[k] for k in ('deployable','scoringPerformed','trainingPerformed',
                                                'targetOutcomesIncluded','frozenH2Changed','independentEvaluation')))
        self.assertNotRegex(json.dumps(report), 'accountId|playerId|radiantWin|teamAWon|steamId|[pP]robability')
