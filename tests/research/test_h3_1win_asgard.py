import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools' / 'research'))
import review_h3_1win_asgard as review


def draft(mid, sid, start, end, league='10'):
    return dict(matchId=mid, seriesId=sid, leagueId=league, isPro=True,
                startedAtUs=str(start * 10**6), completedAtUs=str(end * 10**6),
                players=[dict(slot=k, heroId=h) for k,h in zip(review.SLOTS, range(1,11), strict=True)])


class AsgardTests(unittest.TestCase):
    def setUp(self):
        self.ids = ['101','102']
        self.targets = {'101':draft('101','11',200,300), '102':draft('102','11',400,500)}
        self.donor = draft('99','9',10,100,review.LEAGUE)
        self.times = {'99':dict(parsedDateTime=110, statsDateTime=120, fetchedAt='2026-12-17T00:00:00Z')}
        self.builds = dict.fromkeys(['99',*self.ids],review.win.BUILD)

    def compare(self):
        return review.compare('11',self.ids,self.targets,{'99':self.donor},{},self.times,self.builds,{})

    def test_strict_build_and_each_kind_only_once(self):
        result = self.compare()
        self.assertEqual(result['closedRequirements'],6)
        self.assertEqual(result['beforeStatus'],'draft_gap')
        self.assertEqual(result['afterStatus'],'ready_for_replay_review')
        del self.builds['101']
        pending = self.compare()
        self.assertEqual(pending['closedRequirements'],3)
        self.assertEqual(pending['afterStatus'],'needs_metadata')
        self.assertEqual(pending['additionalMatches'][0]['pendingTargetBuild'],['99'])
        self.builds['101'] = '6878'
        self.assertEqual(self.compare()['afterStatus'],'build_or_processing_gap')

    def test_both_clocks_and_finish_must_precede_first_map(self):
        for key in ('statsDateTime','parsedDateTime'):
            self.times['99'][key] = 200
            self.assertEqual(self.compare()['timelyAsgardIds'],[])
            self.times['99'][key] = 120
        self.donor['completedAtUs'] = str(200*10**6)
        self.assertEqual(self.compare()['timelyAsgardIds'],[])

    def test_unknown_professional_status_cannot_close_a_gap(self):
        self.donor['isPro'] = None
        with self.assertRaises(ValueError):
            self.compare()
        other = {'99':self.donor}
        review.check_partition({'99'},{},other,{'99':{}},{})
        result = review.compare('11',self.ids,self.targets,{},other,self.times,self.builds,{'99':{}})
        self.assertEqual(result['closedRequirements'],0)
        self.assertTrue(result['blockedEvenWithAlternatives'])
        self.assertEqual(result['blockingGaps'][0]['alternatives'],{'99':'series_conflict'})
        with self.assertRaises(ValueError):
            review.check_partition({'99','98'},{},other,{},{})

    def test_reject_duplicate_slots_and_non_distinct_heroes(self):
        game = dict(series='9',league=review.LEAGUE,lobby=1,mode=2,start=10,end=100)
        row = dict(match_id='99',series_id='9',leagueid=review.LEAGUE,tier='excluded',
                   lobby_type=1,game_mode=2,start_time=10,duration=90,
                   slots=review.SLOTS,heroes=list(range(1,11)))
        self.assertIsNone(review.unconfirmed(row,game)['isPro'])
        for change in (dict(slots=[0]*10),dict(heroes=[1]*10),dict(series_id='8')):
            with self.assertRaises(ValueError):
                review.unconfirmed({**row,**change},game)

    def test_clock_conflict_and_missing_receipt(self):
        record = self.times['99']
        with self.assertRaises(ValueError):
            review.merge_times(self.times,{'99':dict(record,statsDateTime=119)})
        self.times['99'] = dict(record,fetchedAt=None)
        with self.assertRaises(ValueError):
            self.compare()
        review.merge_times(self.times,{'99':record})
        self.assertEqual(self.times['99'],record)

    def test_rolling_window_includes_exact_floor_and_excludes_late_map(self):
        start = 10 + 96*3600
        pool = {'101':draft('101','11',start,start+1),'102':draft('102','11',start+2,start+3),
                '97':draft('97','7',9,40),'98':draft('98','8',10,40),'99':draft('99','9',90,start)}
        games = {k:dict(series=m['seriesId'],start=int(m['startedAtUs'])//10**6,
                        end=int(m['completedAtUs'])//10**6,league='10',lobby=1,mode=2) for k,m in pool.items()}
        original = dict(timelyAsgardIds=[],cutoffAtUs=str(start*10**6),blockingGaps=[])
        def check():
            return review.rolling_window('11',self.ids,original,pool,{},games,
                                         {'10':{'tier':'professional'}},{},self.builds)
        self.assertEqual(check()['proDrafts'],1)
        self.assertEqual(check()['firstGap']['unverified'],['98'])
        del pool['98']
        with self.assertRaises(ValueError):
            check()

    def test_frozen_scope_and_separate_exploratory_result(self):
        packet = review.read_pinned(ROOT/'docs/evidence/s3-04-h3-1win-asgard.json',review.REPORT_SHA)
        rows = packet['series']
        self.assertEqual((len(rows),sum(len(r['mapIds']) for r in rows.values())),(8,19))
        self.assertEqual(len(packet['verifiedAsgard']),5)
        self.assertEqual(len(packet['unconfirmedIds']),16)
        self.assertFalse(set(packet['verifiedAsgard']) & set(packet['unconfirmedIds']))
        self.assertEqual({s:r['closedRequirements'] for s,r in rows.items() if r['closedRequirements']},
                         {'1127050':1,'1127197':3})
        self.assertTrue(all(r['blockedEvenWithAlternatives'] for r in rows.values()))
        self.assertEqual(packet['rollingWindow']['needsMetadata'],
                         ['1126732','1127050','1127197','1127383','1127604'])
        self.assertEqual(packet['verifiedCommon'],dict(maps=46,wholeSeries=23))
        for key in ('queueChanged','calibrationMapsAdded','trainingPerformed','independentEvaluation',
                    'targetOutcomesIncluded','scoringPerformed','deployable'):
            self.assertFalse(packet[key])
        self.assertNotRegex(json.dumps(packet).lower(),
                            'steamid|token|password|radiantwin|teamawon|playerid|accountid|probability')
