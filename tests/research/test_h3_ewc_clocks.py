import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/'tools'/'research'))
from review_h3_ewc_clocks import clock_row, coverage, processed_before, sha


class EwcClockTest(unittest.TestCase):
    def test_both_clocks_must_be_strictly_earlier(self):
        for parsed, stats, expected in [
            (9,8,True), (10,9,False), (9,10,False), (8,11,False),
            (None,8,False), (8,None,False), (None,None,False),
        ]:
            with self.subTest(parsed=parsed, stats=stats):
                self.assertEqual(processed_before({'parsedDateTime':parsed,'statsDateTime':stats},10_000_000),expected)

    def test_target_projection_refuses_outcome_or_wrong_league(self):
        target = {'matchId':'123','seriesId':'3','startedAtUs':'1000000','completedAtUs':'2000000','isPro':True}
        payload = dict(id=123, seriesId=3, leagueId=19785, startDateTime=1, durationSeconds=1, gameVersionId=188,
                       parsedDateTime=10,statsDateTime=12)
        for extra, valid in [({},True),({'didRadiantWin':True},False),({'leagueId':10},False),({'parsedDateTime':0},False)]:
            with self.subTest(extra=extra):
                text = json.dumps({'data':{'match':payload|extra}})
                r = {'url':'https://api.stratz.com/graphql','status':200,'body':text,'sha256':sha(text.encode()),
                     'fetchedAt':'2026-11-25T00:00:00Z'}
                if valid:
                    self.assertEqual(clock_row(target,r,False)['statsDateTime'],12)
                else:
                    with self.assertRaises(ValueError):
                        clock_row(target,r,False)

    def test_historical_slots_must_match_even_when_timestamps_agree(self):
        players = [{'slot':slot,'heroId':i+1,'kills':i} for i,slot in enumerate([0,1,2,3,4,128,129,130,131,132])]
        match = {'matchId':'123','seriesId':'3','isPro':True,'startedAtUs':'1000000','completedAtUs':'2000000','players':players}
        external = [{'playerSlot':p['slot'],'heroId':p['heroId'],'kills':p['kills']} for p in players]
        external[0]['kills'] += 1
        text = json.dumps({'data':{'match':dict(id=123,seriesId=3,leagueId=19785,startDateTime=1,durationSeconds=1,
                            gameVersionId=188,parsedDateTime=3,statsDateTime=4,players=external)}})
        with self.assertRaisesRegex(ValueError,'projection differs'):
            clock_row(match,dict(url='https://api.stratz.com/graphql',status=200,body=text,
                      sha256=sha(text.encode()),fetchedAt='2026-11-25T00:00:00Z'),True)

    def test_missing_or_sibling_history_cannot_cover_target(self):
        target = dict(players=[],seriesId='123',startedAtUs='10000000')
        self.assertFalse(coverage([],target)['covered'])
        with self.assertRaisesRegex(ValueError,'Ineligible earlier map'):
            coverage([dict(target,matchId='456',completedAtUs='8000000')],target)


if __name__ == '__main__':
    unittest.main()
