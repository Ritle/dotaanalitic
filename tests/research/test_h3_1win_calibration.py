from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_1win_calibration import (
    BUILD, CUTOFFS, IDS, PARENT, RECEIPT, REPORT_SHA, TARGETS, join, micros, processed_before, read_pinned, series_key,
)


class OneWinCalibrationTests(unittest.TestCase):
    def setUp(self):
        self.parent = read_pinned(*PARENT)
        self.report = read_pinned(PARENT[0].with_name('s3-04-h3-1win-calibration.json'), REPORT_SHA)
        self.evidence = self.report['series']
        self.tables = {sid:dict(orders=self.report['featureOrder'], rows=[
            r for r in self.report['rows'] if r['matchId'] in ids]) for sid, ids in TARGETS.items()}

    def test_append_four_targets_and_preserve_every_previous_row(self):
        report = self.report
        rows = join(self.parent, self.tables, self.evidence)
        self.assertEqual(rows, report['rows'])
        self.assertEqual([r for r in rows if r['matchId'] not in IDS], self.parent['rows'])
        self.assertEqual(report['inputs']['parent'], PARENT[1])
        self.assertEqual(report['addedCalibrationMapIds'], IDS)
        self.assertEqual(report['verifiedCommon'], dict(maps=46,wholeSeries=23))
        self.assertEqual(report['minimumMaps'] - len(rows), report['remainingMaps'])
        self.assertEqual(report['remainingMaps'], 4)
        self.assertEqual(report['independentDisposition'], 'excluded_as_previously_exposed')
        self.assertFalse(any(report[k] for k in ('trainingPerformed','scoringPerformed','deployable',
            'independentEvaluation','targetOutcomesIncluded','strictEligibleMaps','frozenH2Changed','labelBalanceChecked')))
        for key in ('accountId','playerId','radiantWin','teamAWon','winner','steamId','bytesBase64'):
            self.assertNotIn(key, json.dumps(report))

    def test_two_distinct_map_starts_one_history_cutoff_per_series(self):
        for sid, starts in [('1127063',[1785758628,1785762299]), ('1127136',[1785769378,1785773641])]:
            rows = self.tables[sid]['rows']
            self.assertEqual([micros(r['startedAt']) for r in rows], [x*10**6 for x in starts])
            self.assertEqual({r['featureHistoryCutoffAtUs'] for r in rows}, {str(CUTOFFS[sid])})
            self.assertEqual({r['seriesKey'] for r in rows}, {series_key(sid)})
            self.assertTrue(all(r['serverBuild'] == BUILD for r in rows))
            self.assertEqual(rows[0]['inputs'][0], rows[1]['inputs'][0])
            self.assertNotEqual(rows[0]['inputs'][1], rows[1]['inputs'][1])
            for row in rows:
                self.assertTrue(all(row['historyCoverage'][key] > 0
                                    for key in ('alliesA','alliesB','enemies','heroesWithKills')))

    def test_exposure_and_clock_boundaries_for_shared_history(self):
        receipt = read_pinned(*RECEIPT)
        self.assertEqual(self.report['guard'], receipt['after'])
        all_ids = set(receipt['snapshot']['inventory']['mapIds'])
        large, small = [set(self.evidence[s]['historyIds']) for s in TARGETS]
        self.assertEqual(large, all_ids)
        self.assertTrue(small < large)
        self.assertEqual(len(small), 4)
        self.assertFalse(all_ids.intersection(IDS))
        for sid, proof in self.evidence.items():
            cutoff = CUTOFFS[sid]
            self.assertEqual(set(proof['historyEvidence']), set(proof['historyIds']))
            self.assertEqual(set(proof['targets']), set(TARGETS[sid]))
            for mid, clock in proof['historyEvidence'].items():
                self.assertTrue(processed_before(clock, cutoff))
                for key in ('statsDateTime','parsedDateTime'):
                    self.assertFalse(processed_before({**clock,key:cutoff//10**6},cutoff))
                if mid in small:
                    self.assertEqual(clock, self.evidence['1127136']['historyEvidence'][mid])
        self.assertEqual(self.report['clientProvenance']['resource']['sha256'], self.report['inputs']['client'])
        self.assertEqual(self.report['clientProvenance']['build'], BUILD)

    def test_primary_elo_is_not_replaced_by_the_alternate_control(self):
        recovery = self.report['recovered']['rows']
        self.assertEqual(set(recovery), set(IDS))
        self.assertEqual(len({r['pc2Control']['omittedIdsSha256'] for r in recovery.values()}), 1)
        for sid, minimum in [('1127063',22), ('1127136',160)]:
            for row in self.tables[sid]['rows']:
                local = recovery[row['matchId']]
                alt = local['pc2Control']
                self.assertEqual(local['coverage']['nRaw'], 1791)
                self.assertEqual(alt['coverage']['nRaw'], 1772)
                self.assertEqual(alt['omittedMaps'], 19)
                for c in [local,alt]:
                    self.assertEqual(c['coverage']['minimumPlayerMaps'], minimum)
                    self.assertEqual(c['coverage']['playersMeetingMinimum'], 10)
                self.assertNotEqual(local['eloHistorySha256'], alt['eloHistorySha256'])
                self.assertEqual(row['inputs'][:2], [local['inputs'][k] for k in self.report['featureOrder']['H2']])
                self.assertNotEqual(alt['eloLogit'], row['inputs'][0])
                self.assertAlmostEqual(alt['eloLogit'] - row['inputs'][0], alt['eloLogitDelta'], places=13)

    def test_reject_incomplete_sibling_duplicate_wrong_side_build_or_order(self):
        for sid,ids in TARGETS.items():
            with self.assertRaises(ValueError):
                tables = deepcopy(self.tables)
                tables[sid]['rows'].pop()
                join(self.parent,tables,self.evidence)
            second = self.tables[sid]['rows'][1]
            bad = [dict(matchId=ids[0]), dict(teamASide='dire' if second['teamASide']=='radiant' else 'radiant'),
                   dict(serverBuild='6881'), dict(featureHistoryCutoffAtUs=str(micros(second['startedAt']))),
                   dict(historyIds=[ids[0], *second['historyIds'][1:]]), dict(inputs=[0]*13+[float('nan')])]
            for change in bad:
                with self.subTest(sid=sid,field=next(iter(change))), self.assertRaises(ValueError):
                    tables = deepcopy(self.tables)
                    tables[sid]['rows'][1].update(change)
                    join(self.parent,tables,self.evidence)
            with self.assertRaises(ValueError):
                tables = deepcopy(self.tables)
                tables[sid]['orders']['H2'].reverse()
                join(self.parent,tables,self.evidence)
