"""Synthetic cutoff and lineage checks, plus a pinned aggregate regression. No remote reads."""
from pathlib import Path
import json
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'tools'/'research'))
import review_h3_calibration_h2_cutoffs as audit


def row(mid, stamp):
    return dict(matchId=mid, startedAt=stamp, seriesKey='["opendota","22"]',
                teamASide='radiant',window='calibration',featureHistoryCutoffAtUs='1000000',
                inputs=[0]*14)


class CalibrationCutoffs(unittest.TestCase):
    def test_require_complete_ordered_series_and_h3_opener(self):
        rows = {'2':row('2','1970-01-01T00:00:02Z'),'1':row('1','1970-01-01T00:00:01Z')}
        self.assertEqual(audit.group_rows(rows),{'22':['1','2']})
        with self.assertRaises(ValueError):
            audit.group_rows({'2':rows['2']})
        rows['2']['featureHistoryCutoffAtUs'] = '2000000'
        with self.assertRaises(ValueError):
            audit.group_rows(rows)

    def test_equal_inputs_and_id_do_not_imply_equal_cutoffs(self):
        groups = {'22':['1','2']}
        r2 = {'2':dict(pairedEligible=True,inputs=dict.fromkeys(audit.BASE_FEATURES,0))}
        self.assertEqual(audit.origin('2',r2,row('2','')),'same_values')
        details = {k:dict(matchId=k,startedAtUs=k,seriesStartUs='1',source='pc1',cutoffAtUs='1',
                          r2Status=audit.origin(k,r2,row(k,'')),changedAtSeriesCutoff=[]) for k in ('1','2')}
        summary = audit.summarize(groups,details)
        self.assertEqual(summary['byOrigin'],{'pc1':2})
        self.assertEqual(summary['mapAndSeriesCutoffsDiffer'],0)
        details['2']['cutoffAtUs'] = '2'
        with self.assertRaisesRegex(ValueError,'cutoff'):
            audit.summarize(groups,details)
        details['2']['source'] = 'r2'
        with self.assertRaisesRegex(ValueError,'Mixed'):
            audit.summarize(groups,details)

    def test_recovered_map_may_have_old_ineligible_or_changed_inputs(self):
        old = dict(pairedEligible=False,inputs=None)
        change = dict(pairedEligible=True,inputs=dict(zip(audit.BASE_FEATURES,[0,1])))
        r2 = {'1':old,'2':change}
        self.assertEqual([audit.origin(k,r2,row(k,'')) for k in ('1','2','3')],
                         ['ineligible','different_values','absent'])

    def test_ledger_orders_by_completion_then_numeric_id_and_rejects_siblings(self):
        pool = {'10':(1,4),'2':(2,4),'3':(3,5),'4':(4,6)}
        pin = audit.hash_ids(['2','10'])
        self.assertEqual(audit.check_ledger(pool,5,{'3'},pin,2),['2','10'])
        for cutoff,excluded in [(4,set()),(6,set()),(5,{'2'})]:
            with self.assertRaises(ValueError):
                audit.check_ledger(pool,cutoff,excluded,pin,2)
        with self.assertRaises(ValueError):
            audit.check_ledger(pool,5,set(),audit.hash_ids(['10','2']),2)

    def test_identity_conflict_excludes_full_series_but_later_evidence_does_not(self):
        def link(pid):
            return dict(playerId=pid,externalAccountId='1',status='verified',evidenceRef='ok',
                        fetchedAt='1970-01-01T00:00:01Z',knownAt=None,eventAt=None)
        maps = [dict(seriesKey='x',startedAtUs='2',teamA=[dict(accountId='1',playerId='p')],teamB=[]),
                dict(seriesKey='x',startedAtUs='3',teamA=[],teamB=[])]
        verified, second = link('p'),link('q')
        history = dict(snapshotAtUs='1000000',warmupFromAtUs='1',identities=[verified,second],maps=maps)
        self.assertEqual(audit.eligible_pool(history),[])
        second['knownAt'] = '1970-01-01T00:00:02Z'
        self.assertEqual(audit.eligible_pool(history),maps)
        maps[1]['startedAtUs'] = '0'
        self.assertEqual(audit.eligible_pool(history),[])

    def test_practice_edge_swap_and_duplicate_guards(self):
        cutoff = 100*audit.DAY_US
        low = cutoff-90*audit.DAY_US
        targets = [dict(slot=k,heroId=i,accountId=str(i)) for i,k in enumerate(audit.SLOTS,1)]
        pool = {'1':(low-1,low+1),'2':(low,low+1),'3':(low,cutoff)}
        heroes = {'1':{('1',1)},'2':{('1',1),('6',7),('2',2)},'3':set()}
        def run(ids,side):
            return audit.practice(ids,pool,heroes,targets[::-1],side,cutoff)
        self.assertEqual(run(['1','2'],'radiant'),([[1,1,0,0,0],[0]*5],['2']))
        self.assertEqual(run(['1','2'],'dire'),([[0]*5,[1,1,0,0,0]],['2']))
        for ids in (['3'],['2','2']):
            with self.assertRaises(ValueError):
                run(ids,'radiant')
        targets[0]['accountId']=targets[1]['accountId']
        with self.assertRaises(ValueError):
            run(['2'],'dire')

    def test_pc2_checks_individual_counts_even_if_delta_unchanged(self):
        packet = dict(inputs=dict.fromkeys(audit.BASE_FEATURES,0),
                      basis={k+side:[n]*5 for side in ('A','B') for k,n in
                             [('observedMapsOnHero',1),('ratings',1500)]})
        def run(n):
            return audit.verify_recovered('1',row('1',''),10,packet,['2'],[[n]*5,[n]*5],['2'],'pc2')
        self.assertEqual(run(1)['practiceMaps'],1)
        with self.assertRaisesRegex(ValueError,'practice counts'):
            run(2)

    def test_pc1_rejects_unexpected_practice_membership(self):
        packet = dict(inputs=dict.fromkeys(audit.BASE_FEATURES,0),practiceMaps=1,
                      practiceHistorySha256=audit.hash_ids(['2']),zeroObservedPractice=0)
        def run(k):
            return audit.verify_recovered('1',row('1',''),10,packet,['2','3'],[[1]*5,[1]*5],[k],'pc1')
        self.assertEqual(run('2')['practiceMaps'],1)
        with self.assertRaisesRegex(ValueError,'practice ledger'):
            run('3')


class FrozenChecks(unittest.TestCase):
    def test_pinned_summary_and_four_overlapping_ids(self):
        report = audit.read_pinned(ROOT/'docs/evidence/s3-04-h3-calibration-h2-cutoffs.json',audit.REPORT_SHA)
        rows, summary = report['rows'], report['summary']
        self.assertEqual(audit.summarize(report['groups'],rows),
                         {k:v for k,v in summary.items() if k!='originalSecondMaps'})
        self.assertEqual(summary['byOrigin'],dict(r2=22,pc1=6,pc2=14))
        self.assertEqual(summary['mapAndSeriesCutoffsDiffer'],11)
        self.assertEqual(summary['changedAtOpening'],dict(zip(audit.BASE_FEATURES,[11,10])))
        self.assertEqual(summary['siblingMapsVerifiedAsOf'],0)
        self.assertEqual({k:r['r2Status'] for k,r in rows.items()
                          if r['source']!='r2' and r['r2Status']!='absent'},
                         {'8887432754':'different_values','8888173515':'ineligible',
                          '8888279558':'ineligible','8890268632':'same_values'})
        self.assertNotIn('1120991',report['groups'])
        self.assertEqual(report['verifiedCommon'],dict(maps=42,wholeSeries=21))
        self.assertEqual(report['remainingMaps'],8)
        self.assertFalse(any(report[k] for k in ('calibrationMapsAdded','deployable','trainingPerformed',
                                                'targetLabelsUsed','independentEvaluation','scoringPerformed')))
        self.assertNotIn('accountId',json.dumps(report))
