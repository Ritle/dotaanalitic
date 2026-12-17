from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_1119295 import (
    BUILD, CUTOFF, HISTORY_SHA, IDS, PARENT, REPORT_SHA, SID, SLOTS,
    checked_pool, digest, disposition, read_pinned,
)

ROOT = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


def synthetic_page():
    rows = [dict(match_id=str(i+1),series_id=str(i//2+1),leagueid='1',tier='professional',lobby_type=1,
                 start_time=CUTOFF-1800, duration=1200, slots=SLOTS, heroes=list(range(1,11)),
                 game_mode=2,total=48) for i in range(48)]
    return dict(rows=rows,rowCount=len(rows))


def receipt(data):
    text = json.dumps(data)
    return dict(body=text,sha256=digest(text.encode()),fetchedAt='2026-12-17T14:35:27.344Z')


class Ewc1119295Test(unittest.TestCase):
    def setUp(self):
        self.report = read_pinned(ROOT / 's3-04-h3-ewc-1119295-readiness.json', REPORT_SHA)

    def test_only_earlier_verified_supplement_and_both_account_policies(self):
        old = read_pinned(ROOT / 's3-04-h3-ewc-1118590-calibration.json', HISTORY_SHA)
        self.assertEqual(self.report['inputs']['verifiedHistory'], old['inputs']['verifiedHistory'])
        self.assertEqual(len(old['earlyMaps']['history']), 8)
        self.assertFalse(set(old['earlyMaps']['history']).intersection(IDS))
        rows = self.report['h2']['rows']
        self.assertEqual(set(rows),set(IDS))
        self.assertEqual(len({r['eloHistorySha256'] for r in rows.values()}),1)
        for mid, slots in zip(IDS, [[1,4],[129,132]],strict=True):
            r = rows[mid]
            self.assertEqual(r['deficits'],[dict(slot=s,before=2,after=10) for s in slots])
            for version, count in [(r,1666),(r['pc2Control'],1649)]:
                self.assertEqual(version['before']['nRaw'], count)
                self.assertEqual(version['before']['playersMeetingMinimum'], 8)
                self.assertEqual(version['after']['nRaw'], count+8)
                self.assertEqual(version['after']['playersMeetingMinimum'], 10)
                self.assertEqual(version['after']['minimumPlayerMaps'], 10)

    def test_later_series_timely_flag_does_not_override_this_cutoff(self):
        clock = dict(parsedDateTime=CUTOFF-2,statsDateTime=CUTOFF-1,timely=False)
        self.assertEqual(disposition(BUILD,clock,CUTOFF),'needs_full_review')
        for k in ('statsDateTime','parsedDateTime'):
            for delta in (0,1):
                late = {**clock,k:CUTOFF+delta,'timely':True}
                self.assertEqual(disposition(BUILD,late,CUTOFF),'processed_too_late')
            with self.assertRaises(ValueError):
                disposition(BUILD,{**clock,k:None},CUTOFF)
        self.assertEqual(disposition('6856',None,CUTOFF),'different_build')
        with self.assertRaises(ValueError):
            disposition(None,clock,CUTOFF)

    def test_both_targets_fail_a_necessary_pair_check(self):
        self.assertEqual(self.report['observedBuilds'],dict.fromkeys(IDS,BUILD))
        screen = self.report['h3NecessaryPairCheck']
        self.assertEqual((screen['lookbackHours'],screen['rowsReviewed'],screen['captainsModeWithSeries']),(48,48,46))
        first,second = [screen['checks'][mid] for mid in IDS]
        self.assertEqual([first['requiredPair'],second['requiredPair']],['radiantAlly','direAlly'])
        self.assertEqual([len(first['matches']),len(second['matches'])],[6,5])
        witness = first['matches']['8891227605']
        self.assertEqual(witness['statsDelaySeconds'],19488)
        self.assertEqual(witness['build'],BUILD)
        self.assertEqual(witness['reason'],'processed_too_late')
        self.assertEqual(disposition(BUILD,witness,CUTOFF),witness['reason'])
        for row in (first,second):
            self.assertEqual(row['eligible'],0)
            for mid,m in row['matches'].items():
                self.assertNotIn(mid,IDS)
                self.assertNotEqual(m['seriesId'],SID)
                if mid != '8891227605':
                    self.assertIn(m['build'],('6852','6856'))
                    self.assertEqual(m['reason'],'different_build')

    def test_reject_partial_page_duplicates_target_wrong_slots_or_late_completion(self):
        data = synthetic_page()
        self.assertEqual(len(checked_pool(receipt(data))),48)
        for fields in [dict(match_id='2'),dict(match_id=IDS[0]),dict(series_id=SID),dict(duration=1800),
                       dict(start_time=CUTOFF-48*3600-1),dict(slots=SLOTS[::-1]),dict(heroes=[1]*10),
                       dict(total=49),dict(lobby_type=0),dict(tier='amateur')]:
            changed = deepcopy(data)
            changed['rows'][0].update(fields)
            with self.subTest(fields=fields),self.assertRaises(ValueError):
                checked_pool(receipt(changed))
        data['rows'][0]['game_mode'] = 1
        data['rows'][1]['series_id'] = None
        self.assertEqual(len(checked_pool(receipt(data))),46)
        data['rows'].pop()
        with self.assertRaises(ValueError):
            checked_pool(receipt(data))

    def test_no_partial_admission_no_labels_or_private_fields(self):
        r = self.report
        parent = read_pinned(ROOT / 's3-04-h3-1win-calibration.json',PARENT)
        self.assertEqual(r['inputs']['parent'],PARENT)
        self.assertFalse(set(IDS).intersection(x['matchId'] for x in parent['rows']))
        self.assertEqual(r['verifiedCommon'],parent['verifiedCommon'])
        self.assertEqual([r[k] for k in ('h2MapsReady','h3MapsReady','calibrationMapsAdded','remainingMaps')],[2,0,0,4])
        self.assertFalse(any(r[k] for k in ('deployable','trainingPerformed','scoringPerformed','independentEvaluation',
                                            'targetOutcomesIncluded','frozenH2Changed')))
        for field in ('accountId','playerId','teamAWon','radiantWin','winner','bytesBase64','token'):
            self.assertNotIn(field,json.dumps(r))
