from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'tools'/'research'))
import review_h3_1win_pair_proof as proof


class HistoryProofTests(unittest.TestCase):
    def test_packet_flag_does_not_override_a_conflicting_or_unknown_tier(self):
        for tier in ('excluded', 'amateur', None, 'unset'):
            self.assertFalse(proof.eligible(dict(isPro=True), tier))
        for tier in ('premium', 'professional'):
            self.assertTrue(proof.eligible(dict(isPro=True), tier))
            for flag in (1, 'true', False, None):
                self.assertFalse(proof.eligible(dict(isPro=flag), tier))

    def test_quarantine_removes_entire_dependent_series_without_rewriting_rows(self):
        rows = [dict(seriesKey='a', matchId='1', historyIds=['9']),
                dict(seriesKey='b', matchId='3', historyIds=['8']),
                dict(seriesKey='a', matchId='2', historyIds=['8'])]
        original = deepcopy(rows)
        self.assertEqual(proof.quarantine(rows, {'9'}), [original[1]])
        self.assertEqual(proof.quarantine(rows, {'8'}), [])
        self.assertEqual(proof.quarantine(rows, set()), original)
        self.assertEqual(rows, original)
        for extra in (rows[0], dict(seriesKey='c', matchId='4', historyIds=[])):
            with self.assertRaises(ValueError):
                proof.quarantine(rows+[extra], {'9'})

    def test_slot_binding_and_locator_require_independent_facts(self):
        m = dict(matchId='3', seriesId='2', leagueId='1', startedAtUs='1000000', completedAtUs='5000000',
                 players=[dict(slot=128,heroId=8)], gameVersionId=189)
        row = dict(radiantTeamId=3, direTeamId=2, league=None, replaySalt=None, clusterId=4,
                   startDateTime=1, durationSeconds=4)
        od = dict(match_id='3', series_id='2', leagueid='1', game_mode=2, lobby_type=1,
                  start_time=1, duration=4, cluster=4, replay_salt=5, radiant_team_id='3', dire_team_id='2')
        self.assertEqual(proof.corroborate('3',m,m,row,od), ['2','3'])
        swapped = dict(row, radiantTeamId=2, direTeamId=3)
        self.assertEqual(proof.corroborate('3',m,m,swapped,None), ['2','3'])
        for change in (dict(replaySalt=8), dict(direTeamId=3), dict(clusterId=0),
                       dict(league={'tier':'PROFESSIONAL'}), swapped):
            with self.assertRaises(ValueError):
                proof.corroborate('3',m,m,dict(row,**change),od)
        for change in (dict(seriesId='9'), dict(players=[dict(slot=0,heroId=8)])):
            with self.assertRaises(ValueError):
                proof.corroborate('3',m,dict(m,**change),row,od)
        with self.assertRaises(ValueError):
            proof.corroborate('3',m,m,row,dict(od,replay_salt=None))

    def test_clock_identity_and_strict_cutoff(self):
        m = dict(matchId='3', seriesId='2', leagueId='1', startedAtUs='1000000', completedAtUs='5000000')
        r = dict(id=3, seriesId=2, leagueId=1, startDateTime=1, durationSeconds=4,
                 gameVersionId=189, parsedDateTime=6, statsDateTime=8)
        times = {}
        stamp = '1970-01-01T00:00:10Z'
        proof.bind_clock(m,r,stamp,times)
        self.assertFalse(proof.processed_before(times['3'],8000000))
        self.assertTrue(proof.processed_before(times['3'],8000001))
        for fields in (dict(id=4),dict(seriesId=1),dict(durationSeconds=2),dict(leagueId=2),
                       dict(parsedDateTime=4),dict(statsDateTime=11),dict(statsDateTime=None)):
            with self.assertRaises(ValueError):
                proof.bind_clock(m,dict(r,**fields),stamp,{})
        with self.assertRaises(ValueError):
            proof.bind_clock(m,dict(r,statsDateTime=7),stamp,times)

    def test_pinned_input_is_prior_revision_and_exposures_stay_intact(self):
        r = proof.read_pinned(ROOT/'docs/evidence/s3-04-h3-1win-pair-proof.json', proof.REPORT_SHA)
        base = proof.effective_calibration()
        self.assertEqual(base['verifiedCommon'], dict(maps=42,wholeSeries=21))
        self.assertEqual(r['verifiedCommon'],base['verifiedCommon'])
        self.assertEqual(r['originalCommon'],dict(maps=46,wholeSeries=23))
        self.assertEqual((r['remainingMaps'],len(r['heldHistoryIds'])),(8,5))
        self.assertTrue(set(proof.win.IDS).isdisjoint(row['matchId'] for row in base['rows']))
        self.assertEqual(set(r['affectedSeries']),set(proof.win.TARGETS))
        for sid, case in r['affectedSeries'].items():
            self.assertEqual(set(case['maps']), set(proof.win.TARGETS[sid]))
            self.assertTrue(all(not row['covered'] for row in case['maps'].values()))
        self.assertTrue(all(not r[k] for k in ('frozenCalibrationChanged','calibrationMapsAdded','exposureChanged',
            'queueChanged','targetOutcomesIncluded','scoringPerformed','trainingPerformed','independentEvaluation',
            'deployable')))
        self.assertNotRegex(json.dumps(r).lower(), 'token|password|steamid|accountid|playerid|radiantwin|teamawon|https?://')

    def test_pinned_groups_replay_availability_and_replacement_limits(self):
        r = proof.read_pinned(ROOT/'docs/evidence/s3-04-h3-1win-pair-proof.json', proof.REPORT_SHA)
        groups = r['review']['groups']
        self.assertEqual(groups['1126853']['build'],'6882')
        self.assertTrue(groups['1126853']['replayHeaderVerified'])
        self.assertIsNone(groups['1126278']['build'])
        self.assertFalse(groups['1126278']['replayLocatorAvailable'])
        for item in groups.values():
            self.assertIsNone(item['isPro'])
            self.assertEqual(item['openDotaTier'],'excluded')
        search = r['alternatives']
        self.assertEqual(len(search['newClockIds']),18)
        for sid,mid,kind,count in [('1127063','8927374543','radiantAlly',5),('1127136','8927786392','direAlly',18)]:
            group = search['groups'][sid]
            self.assertTrue(group['blockedEvenIfBuildsMatch'])
            gap, = [c for c in group['checks'] if not c['timelyIds']]
            self.assertEqual((gap['mapId'],gap['kind'],len(gap['lateIds'])),(mid,kind,count))
            for k in gap['lateIds']:
                self.assertFalse(proof.processed_before(search['clocks'][k], int(group['cutoffAtUs'])))
        self.assertFalse(search['earlierSeriesDiagnostic']['8927466440']['timely'])
        self.assertEqual(search['earlierSeriesDiagnostic']['8927466440']['direAlly'],1)
