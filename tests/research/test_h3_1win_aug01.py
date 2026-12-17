"""Synthetic boundaries plus the pinned 1win August 1 report."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import review_h3_1win_aug01 as review

EVIDENCE = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


def draft(mid, game, pro=True):
    return dict(matchId=mid, seriesId=game['series'], leagueId=game['league'], isPro=pro,
                startedAtUs=str(game['start']*10**6), completedAtUs=str(game['end']*10**6),
                players=[dict(slot=k,heroId=i+1) for i,k in enumerate(review.SLOTS)])


class AugustReview(unittest.TestCase):
    def setUp(self):
        self.sid = review.LAST
        self.ids = review.GROUPS[self.sid]
        self.first, self.second = self.ids
        self.cut = 1000000
        self.game = dict(league=review.win.LEAGUE, series=self.sid, start=self.cut, end=self.cut+50,
                         mode=2, lobby=1, seriesType=3)
        self.games = {self.first:self.game, self.second:dict(self.game, start=self.cut+80, end=self.cut+120)}
        self.targets = {k:draft(k,g) for k,g in self.games.items()}
        self.past = dict(self.game, start=self.cut-200, end=self.cut-100, series='99')

    def test_strict_four_day_window_and_same_series_guard(self):
        self.assertEqual(review.LOOKBACK, 4*86400)
        games = {'1':dict(self.past,start=self.cut-4*86400), '2':dict(self.past,start=self.cut-4*86400-1),
                 '3':dict(self.past,end=self.cut), '4':dict(self.past,series=self.sid),
                 '5':dict(self.past,start=self.cut+51,end=self.cut+60)}
        result = review.earlier(games, games, self.sid, self.cut, self.cut-review.LOOKBACK)
        self.assertEqual(set(result), {'1'})

    def test_two_ordered_maps_only(self):
        self.assertEqual(review.bounds(self.games, self.sid, self.ids), self.cut)
        for maps in (self.ids[:1],self.ids[::-1], [self.first]*2):
            with self.assertRaises(ValueError):
                review.bounds(self.games, self.sid, maps)
        for change in (dict(seriesType=1), dict(mode=1), dict(lobby=0), dict(start=self.cut+50)):
            games = {**self.games, self.second:dict(self.games[self.second], **change)}
            with self.assertRaises(ValueError):
                review.bounds(games, self.sid, self.ids)
        with self.assertRaises(ValueError):
            review.bounds({**self.games,'3':self.game}, self.sid, self.ids)

    def test_unconfirmed_draft_cannot_resolve_a_gap(self):
        games = {**self.games,'10':self.past}
        alt = draft('10', self.past, None)
        checked = review.check_pairs(games,self.sid,self.targets,{'10':alt},self.cut-300,{}, {})
        self.assertEqual(checked['recentMaps'], 0)
        self.assertTrue(all(g['unconfirmedAlternatives'] == ['10'] for g in checked['gaps']))
        with self.assertRaises(ValueError):
            review.check_pairs(games,self.sid,{**self.targets,'10':alt},{},self.cut-300,{}, {})

    def test_older_match_preserved_outside_planning_window(self):
        games = {**self.games,'10':self.past}
        pool = {**self.targets,'10':draft('10',self.past)}
        checked = review.check_pairs(games,self.sid,pool,{},self.cut-150,{}, {})
        self.assertEqual((checked['historyMaps'],checked['recentMaps']), (1,0))
        self.assertEqual(checked['gaps'][0]['olderMatches'], ['10'])
        self.assertFalse(checked['earlierAlternativesRuledOut'])

    def test_clock_must_precede_first_start_even_for_map_two(self):
        games = {**self.games,'10':self.past}
        pool = {**self.targets,'10':draft('10',self.past)}
        builds = dict.fromkeys(pool,'6882')
        for ts in (self.cut-1, self.cut, self.cut+1):
            times = {'10':dict(parsedDateTime=self.cut-2,statsDateTime=ts,fetchedAt='2026-01-01T00:00:00Z')}
            checked = review.check_pairs(games,self.sid,pool,{},self.cut-200,times,builds)
            self.assertEqual(len(checked['gaps']), 6 if ts>=self.cut else 0)

    def test_independent_protocol_binding_and_tamper_detection(self):
        mid = self.first
        row = dict(id=mid,league=review.win.LEAGUE,radiant='1',dire='2',start_time=self.cut,duration=50,
                   tier='professional',players=[[k,str(100+k)] for k in review.SLOTS])
        game = dict(series_id=int(self.sid),match_id=int(mid),leagueid=int(review.win.LEAGUE),series_type=3,
                    radiant_win=True,lobby_type=1,game_mode=2,radiant_team_id=1,dire_team_id=2,
                    start_time=self.cut,duration=50,players=[dict(player_slot=k,account_id=100+k,hero_id=i+1)
                                                          for i,k in enumerate(review.SLOTS)])

        def check(**overrides):
            body = json.dumps(dict(game,**overrides))
            obs = dict(rawBody=body,source=dict(provider='opendota',endpoint='/matches/'+mid,
                       payloadSha256=review.digest(body.encode()),fetchedAt='2026-10-10T00:00:00Z'))
            return review.validate_protocol(obs,self.targets[mid],row,{'1','2'})
        self.assertEqual(len(check(players=game['players'][::-1])), 10)
        for change in (dict(series_id=0),dict(duration=51),dict(radiant_team_id=2),dict(radiant_win=None),
                       dict(players=game['players'][:-1]),dict(players=game['players'][1:]+[game['players'][1]])):
            with self.assertRaises(ValueError):
                check(**change)

    def test_two_series_keep_the_previous_calibration(self):
        report = review.read_pinned(EVIDENCE/'s3-04-h3-1win-aug01.json',review.REPORT_SHA)
        first, last = (report['series'][sid] for sid in (review.FIRST,review.LAST))
        self.assertEqual((first['historyMaps'],first['recentMaps']), (70,25))
        self.assertIsNone(first['h2'])
        self.assertEqual(first['gaps'][0]['status'], 'draft_gap')
        self.assertEqual((last['historyMaps'],last['recentMaps']), (80,37))
        self.assertEqual([len(g['late']) for g in last['gaps']], [2,3])
        self.assertEqual(last['gaps'][0]['unconfirmedAlternatives'], [])
        self.assertEqual(last['h2']['cutoffAtUs'], last['cutoffAtUs'])
        self.assertEqual(last['h2']['rows'][self.first]['coverage']['minimumPlayerMaps'], 51)
        self.assertEqual(set(last['h2']['rows']), set(self.ids))
        self.assertEqual([last['h2']['rows'][k]['practiceMaps'] for k in self.ids], [32,19])
        self.assertFalse(first['valveNodeVerified'] or last['valveNodeVerified'])
        self.assertEqual(report['verifiedCommon'], dict(maps=46,wholeSeries=23))
        self.assertEqual(report['calibrationMapsAdded'], 0)
        self.assertFalse(any(report[k] for k in ('deployable','scoringPerformed','trainingPerformed',
                                                'targetOutcomesIncluded','frozenH2Changed','independentEvaluation')))
        self.assertNotRegex(json.dumps(report), 'accountId|playerId|radiantWin|teamAWon|steamId|[pP]robability')
