"""Synthetic edge cases for TI inputs and a local integrity check on the frozen summary."""
import json
from math import log, log1p
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'tools'/'research'))
import review_h3_ti_feature_check as review


class InputTests(unittest.TestCase):
    def test_feature_reversal_uses_two_means_and_keeps_zero_experience(self):
        a = [(1600,0)]*5
        b = [(1400,3)]*5
        values = review.h2_values([a,b])
        self.assertAlmostEqual(values[0], log(10)/2)
        self.assertAlmostEqual(values[1], -log(4))
        review.verify_swap(values,review.h2_values([b,a]),review.tables.BASE_FEATURES)
        for invalid in [a[:4],[(float('nan'),0)]*5,[(1400,-1)]*5,[(True,1)]*5]:
            with self.assertRaises(ValueError):
                review.h2_values([a,invalid])

    def test_missing_is_symmetric_and_never_zero(self):
        review.verify_swap([None,1],[None,-1],['a','b'])
        for left,right in [([None],[0]),([0],[None]),([1],[1]),([0],[]),([float('inf')],[-float('inf')])]:
            with self.assertRaises(ValueError):
                review.verify_swap(left,right,['a'])

    def test_moving_window_reinstates_early_map_and_drops_late_one(self):
        first = 100*review.tables.DAY_US
        low = first-90*review.tables.DAY_US
        bounds = {'1':(low,low+1),'2':(first-1,first),'3':(first+1,first+2),'4':(low-1,low+10)}
        self.assertEqual(review.history_window(list(bounds),bounds,first),{'1'})
        self.assertEqual(review.history_window(list(bounds),bounds,first+3),{'2','3'})
        with self.assertRaises(ValueError):
            review.history_window(['1','1'],bounds,first)

    def test_target_uses_slots_and_ignores_outcome_and_kills(self):
        mid = min(review.IDS)
        row = dict(matchId=mid,pairedEligible=True,baselineEligible=True,nominalWindow='calibration',
                   seriesKey='["opendota","1"]',startedAt='2026-01-01T00:00:00Z',teamASide='dire')
        start = review.tables.micros(row['startedAt'])
        raw = dict(matchId=mid,seriesId='1',isPro=True,startedAtUs=str(start),
                   players=[dict(slot=k,heroId=i+1) for i,k in enumerate(review.tables.SLOTS)])
        def run():
            return review.target_draft(mid,'1',row,raw,start)
        expected = run()
        raw['radiantWin'] = True
        raw['players'].reverse()
        raw['players'][0]['kills'] = 999
        self.assertEqual(run(),expected)
        raw['players'][0]['heroId'] = 1
        with self.assertRaises(ValueError):
            run()
        raw['players'][0].update(heroId=10,slot=0)
        with self.assertRaises(ValueError):
            run()

    def test_elo_requires_earlier_completion_and_identity_proof(self):
        p = dict(maps=5,rating=1500,identityProofIds=['1'],reason=None)
        e = dict(policy=dict(scale=400,minCompletedProMapsPerPlayer=5),status='ready',syntheticOnly=False,
                 deployable=False,scenario=dict(targetMatchId='2',cutoffAtUs='10'),history=dict(usedMatchIds=['1']),
                 teamA=[p]*5,teamB=[p]*5)
        def run(end):
            return review.validate_elo('2',e,10,{'1':(1,end)})
        self.assertEqual(run(9),{'1'})
        with self.assertRaises(ValueError):
            run(10)
        p['identityProofIds'] = []
        with self.assertRaises(ValueError):
            run(9)

    def test_history_rejects_another_target_even_from_different_series(self):
        mid, other = min(review.IDS),max(review.IDS)
        parent = dict(series={'1':dict(maps={mid:{}})},knownTimelyTi={other:{}})
        raw = {mid:dict(seriesId='1'),other:dict(seriesId='2')}
        with self.assertRaisesRegex(ValueError,'overlapping'):
            review.eligible(mid,20,20,parent,raw,'outsideUi')

    def test_second_map_changes_both_inputs_and_roster_substitution_fails(self):
        first, mid = review.TARGETS['1130950']
        group = json.dumps(['opendota','1130950'])
        bounds = {'1':(1,2),first:(3,4),mid:(5,6)}
        players = [dict(playerId=str(i+1),accountId=str(i+11),slot=slot,heroId=i+1,
                        priorMatchIds=[],recentMatchIds=[]) for i,slot in enumerate(review.tables.SLOTS)]
        def rating(k):
            e = dict(policy=dict(scale=400,minCompletedProMapsPerPlayer=5),status='ready',syntheticOnly=False,
                     deployable=False,scenario=dict(targetMatchId=k,cutoffAtUs=str(bounds[k][0])),
                     history=dict(usedMatchIds=['1'] if k==first else ['1',first]))
            for side,team in zip(review.SIDES,(players[:5],players[5:]),strict=True):
                value = 1510 if k==mid and side=='teamA' else 1500
                e[side] = [dict(p,maps=5,rating=value,reason=None,identityProofIds=['1']) for p in team]
            return e
        ratings = {k:rating(k) for k in (first,mid)}
        players[0].update(priorMatchIds=[first],recentMatchIds=[first])
        practice = dict(status='computed_research_only',syntheticOnly=False,feature=log1p(1)/5,
                        scenario=dict(targetMatchId=mid,cutoffAtUs='5',heroBasis='reconstructed_final_receipt'),
                        window=dict(fromAtUs=str(5-90*review.tables.DAY_US),untilAtUs='5'),
                        history=dict(usedMatchIds=[first]))
        for side,team in zip(review.SIDES,(players[:5],players[5:]),strict=True):
            practice[side] = [dict(p,matchIds=p['recentMatchIds'],nRaw=len(p['recentMatchIds']),
                                   log1pCount=log1p(len(p['recentMatchIds']))) for p in team]
        audit = {mid:dict(players=players,seriesKey=group,cutoffAtUs='5')}
        row = dict(seriesKey=group,teamASide='radiant',eloLogit=log(10)/40,
                   inputs=dict(eloLogit=log(10)/40,observedHeroPracticeLog90Delta=log1p(1)/5))
        def run():
            return review.baseline(mid,first,row,{p['slot']:p['heroId'] for p in players},
                                   bounds,ratings,{mid:practice},audit)
        actual, opening, counts = run()
        self.assertEqual(opening[0],[0,0])
        self.assertEqual(counts['changedAtSeriesCutoff'],list(review.tables.BASE_FEATURES))
        review.verify_swap(*actual,review.tables.BASE_FEATURES)
        ratings[first]['teamA'][1]['accountId'] = '999'
        with self.assertRaisesRegex(ValueError,'Lineup'):
            run()


class FrozenTests(unittest.TestCase):
    def test_local_summary_keeps_both_series_out_of_calibration(self):
        report = review.read_pinned(ROOT/'docs/evidence/s3-04-h3-ti-feature-check.json',review.REPORT_SHA)
        self.assertEqual(report['policies']['exact']['completeMaps'],0)
        self.assertEqual(report['policies']['outsideUi']['wholeMaps'],5)
        self.assertEqual(report['changedAtSeriesCutoff'],3)
        self.assertEqual(report['h2SnapshotHashesVerified'],10)
        self.assertEqual(report['calibrationMapsAdded'],0)
        self.assertTrue(report['swappedInputsVerified'])
        self.assertEqual(report['strictEligibleMaps'],0)
        self.assertFalse(any(report[k] for k in ('deployable','scoringPerformed','trainingPerformed',
                                                 'targetLabelsUsed','independentEvaluation')))
        self.assertEqual(len(report['featureOrder']),14)
        self.assertEqual(set(report['rows']),review.IDS)
        for r in report['rows'].values():
            self.assertEqual(r['siblingMapsVerifiedAsOf'],0)
            self.assertIn('allySynergyDelta',r['policies']['exact']['missing'])
            self.assertEqual(r['policies']['outsideUi']['missing'],[])
