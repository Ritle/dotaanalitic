import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools' / 'research'))
import review_h3_1win_rolling as review


def synthetic(mid, sid, start):
    return dict(matchId=mid, seriesId=sid, leagueId='1', isPro=True,
                startedAtUs=str(start * 10**6), completedAtUs=str((start+50) * 10**6),
                players=[dict(slot=k,heroId=h) for k,h in zip(review.previous.SLOTS,range(1,11),strict=True)])


class RollingReviewTests(unittest.TestCase):
    def setUp(self):
        self.clocks = {'10':dict(parsedDateTime=155,statsDateTime=190,fetchedAt='2026-12-17T00:00:00Z')}
        self.builds = {'10':'6882','20':'6882','21':'6882'}

    def test_strict_clock_boundaries_for_a_new_cutoff(self):
        record = self.clocks['10']
        for field in ('parsedDateTime','statsDateTime'):
            clocks = {'10':dict(record, **{field:200})}
            with self.subTest(field=field):
                self.assertEqual(review.evidence('10','20',200000000,clocks,self.builds)['reason'],'late')
                self.assertEqual(review.evidence('10','20',201000000,clocks,self.builds)['reason'],'compatible')

    def test_late_clock_does_not_invent_an_unknown_target_build(self):
        del self.builds['20']
        result = review.evidence('10','20',190000000,self.clocks,self.builds)
        self.assertIsNone(result['sameBuild'])
        self.assertFalse(result['timely'])
        with self.assertRaises(ValueError):
            review.evidence('10','20',200000000,self.clocks,self.builds)

    def test_archive_conflicts_fail_closed(self):
        review.add_version(self.builds,'10','6882')
        for value in ('6884','',None,6882):
            with self.subTest(value=value), self.assertRaises(ValueError):
                review.add_version(self.builds,'10',value)
        self.assertEqual(self.builds['10'],'6882')
        self.clocks['10']['fetchedAt'] = None
        with self.assertRaises(ValueError):
            review.evidence('10','20',200000000,self.clocks,self.builds)

    def series(self):
        maps = {'10':synthetic('10','1',100),'20':synthetic('20','2',200),'21':synthetic('21','2',300)}
        games = {k:dict(series=m['seriesId'],start=int(m['startedAtUs'])//10**6,
                        end=int(m['completedAtUs'])//10**6,league='1',lobby=1,mode=2) for k,m in maps.items()}
        ctx = review.previous.RollingInputs(maps,{},games,{'1':{'tier':'professional'}},{},{},{})
        original = dict(mapIds=['20','21'],cutoffAtUs='200000000',timelyAsgardIds=[],
                        blockingGaps=[dict(mapId='21',kind='radiantAlly')])
        old = review.previous.rolling_window('2',original['mapIds'],original,maps,{},games,ctx.leagues,{},{})
        parent = dict(series={'2':original},rollingWindow=dict(series={'2':old}))
        return review.reevaluate('2',parent,ctx,self.clocks,self.builds)

    def test_map_two_mismatch_blocks_the_whole_series(self):
        self.assertEqual(self.series()['status'],'ready_for_replay_review')
        self.builds['21'] = '6884'
        row = self.series()
        self.assertEqual(row['status'],'build_or_processing_gap')
        self.assertEqual(row['blockingGaps'],3)
        self.assertEqual(row['reviewedPairs'][0]['candidates'][0]['reason'],'different_build')
        self.assertEqual(row['reviewedPairs'][0]['remaining']['differentBuild'],['10'])

    def test_first_start_controls_both_maps(self):
        self.clocks['10']['statsDateTime'] = 250
        row = self.series()
        self.assertEqual(row['historyMaps'],1)
        self.assertEqual(row['blockingGaps'],6)
        self.assertEqual(row['status'],'processing_gap')

    def test_frozen_inventory_counts_maps_separately_from_pair_checks(self):
        report = review.read_pinned(ROOT/'docs/evidence/s3-04-h3-1win-rolling.json',review.REPORT_SHA)
        rows = report['series']
        self.assertEqual((len(rows),sum(len(v['mapIds']) for v in rows.values())),(5,12))
        self.assertTrue(all(v['blockingGaps'] for v in rows.values()))
        decisions = [d for row in rows.values() for g in row['reviewedPairs'] for d in g['candidates']]
        self.assertEqual(len(decisions),12)
        self.assertEqual({d['mapId'] for d in decisions},set(review.CHECKS))
        self.assertEqual(len({d['mapId'] for d in decisions if d['timely']}),7)
        self.assertTrue(all(not d['sameBuild'] if d['timely'] else d['reason']=='late' for d in decisions))
        self.assertEqual({k for k,c in report['candidates'].items() if not c['registered']},
                         {'8923708184','8923899787'})
        self.assertEqual(report['verifiedCommon'],dict(maps=46,wholeSeries=23))
        self.assertEqual(report['secondaryInventory']['absentFromCalendarByLeague'],{'19937':19,'20026':19})
        self.assertFalse(report['secondaryInventory']['usedAsHistory'])
        for key in ('targetOutcomesIncluded','trainingPerformed','scoringPerformed','independentEvaluation',
                    'queueChanged','calibrationMapsAdded','deployable'):
            self.assertFalse(report[key])
        self.assertNotRegex(json.dumps(report).lower(),
                            'token|password|steamid|accountid|playerid|radiantwin|teamawon|probability|https?://')
