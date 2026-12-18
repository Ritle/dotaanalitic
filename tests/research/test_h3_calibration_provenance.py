"""Synthetic histories for admission. These are not provider observations."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'tools'/'research'))
import h3_calibration_sources as proof
import plan_h3_calibration_recovery as plan
import review_h3_calibration_provenance as audit
import review_h3_1win_calibration as archived


class HistoryAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.leagues = {'9': dict(tier='professional')}
        self.games = {'1': dict(series='7', start=100, end=200, league='9', lobby=1, mode=2),
                      '2': dict(series='8', start=300, end=400, league='9', lobby=1, mode=2),
                      '3': dict(series='8', start=500, end=600, league='9', lobby=1, mode=2)}
        self.maps = {mid: dict(matchId=mid, seriesId=g['series'], startedAtUs=str(g['start']*10**6),
                               completedAtUs=str(g['end']*10**6), isPro=True)
                     for mid, g in self.games.items()}
        self.key = '["opendota","8"]'
        self.rows = [dict(matchId=mid, historyIds=['1'], seriesKey=self.key,
                          featureHistoryCutoffAtUs='300000000') for mid in ('2','3')]

    def admit(self):
        proof.check_series(self.rows, self.maps, self.leagues, self.games)

    def test_calendar_and_packet_must_agree(self):
        for tier in ('premium','professional'):
            self.leagues['9']['tier'] = tier
            self.admit()
        for tier in ('excluded','amateur',None,True):
            self.leagues['9']['tier'] = tier
            with self.assertRaisesRegex(ValueError, 'league'):
                self.admit()
        self.leagues['9']['tier'] = 'premium'
        for change in (dict(matchId='2'), dict(seriesId='8'), dict(leagueId='90'),
                       dict(startedAtUs='100000001'), dict(completedAtUs='200000001'),
                       dict(isPro=1), dict(isPro=False), dict(isPro=None)):
            with patch.dict(self.maps['1'], change), self.assertRaises(ValueError):
                self.admit()
        for change in (dict(lobby=True), dict(lobby=0), dict(mode=0), dict(series=None), dict(league='90'),
                       dict(valveMaps=['5'])):
            with patch.dict(self.games['1'], change), self.assertRaises(ValueError):
                self.admit()
        del self.games['1']
        with self.assertRaises(ValueError):
            self.admit()

    def test_full_series_and_strict_first_start(self):
        with patch.dict(self.games['2'], valveMaps=['2','3','4']), self.assertRaises(ValueError):
            self.admit()
        with patch.dict(self.maps['3'], isPro=False), self.assertRaises(ValueError):
            self.admit()
        for values in (dict(historyIds=['1','1']), dict(historyIds=[]), dict(historyIds=['2']),
                       dict(featureHistoryCutoffAtUs='500000000'), dict(seriesKey='["opendota","7"]')):
            with patch.dict(self.rows[1], values), self.assertRaises(ValueError):
                self.admit()
        with patch.dict(self.games['1'], end=300), patch.dict(self.maps['1'], completedAtUs='300000000'):
            with self.assertRaises(ValueError):
                self.admit()
        self.rows.pop()
        with self.assertRaises(ValueError):
            self.admit()

    def test_pro_flag_alone_never_reaches_feature_bridge(self):
        self.leagues['9']['tier'] = 'excluded'
        baseline = {mid:dict(nominalWindow='calibration', seriesKey=self.key,
                             startedAt=f'1970-01-01T00:{time}.000Z',
                             inputs=dict.fromkeys(plan.BASE_FEATURES,0), teamASide='radiant')
                    for mid,time in [('2','05:00'),('3','08:20')]}
        with (patch.object(plan, 'inspect_history', return_value=([self.maps['1']], [])),
              patch.object(plan, 'target_profile', return_value=([[],[]], 'ref', [])),
              patch.object(plan, 'validate_history'),
              patch.object(plan, 'coverage', return_value=dict(covered=True, historyIds=['1'])),
              patch.object(proof, 'source_calendar', return_value=(self.leagues, self.games)),
              patch.object(plan.subprocess, 'run') as bridge):
            with self.assertRaisesRegex(ValueError, 'league'):
                plan.calibration_rows({self.key:dict(maps=['2','3'])}, {}, baseline, self.maps,
                                      dict.fromkeys(self.maps, '7'), {}, {}, dict(refs=[]), [])
            bridge.assert_not_called()

    def test_archive_cannot_replay_another_series_or_altered_donors(self):
        with self.assertRaises(ValueError):
            archived.check_frozen_history(self.rows, self.maps)
        rows = deepcopy(self.rows)
        for row, mid in zip(rows, archived.TARGETS['1127063'], strict=True):
            row.update(seriesKey='["opendota","1127063"]', matchId=mid)
        with self.assertRaises(ValueError):
            archived.check_frozen_history(rows, self.maps)


class FrozenProvenanceTests(unittest.TestCase):
    def test_calendar_recheck_preserves_scope_and_treats_previous_tests_separately(self):
        data = (ROOT/'docs/evidence/s3-04-h3-calibration-provenance.json').read_bytes()
        self.assertEqual(audit.digest(data), audit.REPORT_SHA)
        report = json.loads(data)
        self.assertFalse(any(report[k] for k in ('trainingPerformed','scoringPerformed','deployable',
                                                'targetOutcomesIncluded','independentEvaluation','calibrationChanged')))
        self.assertEqual(report['verifiedCommon'], dict(maps=42,wholeSeries=21))
        self.assertEqual(report['remainingMaps'], 8)
        self.assertEqual(report['sensitivityOnly'], dict(maps=40, wholeSeries=20, excludedSeries=['1130710']))
        self.assertEqual(set(report['earlierStudyOverlap']), {'8946386614','8946552436'})
        for mid, fact in report['maps'].items():
            self.assertEqual(bool(fact['historyPackets']), bool(fact['usedBy']))
            self.assertEqual(fact['tier'], report['leagues'][fact['leagueId']]['tier'])
            if fact['target']:
                self.assertIn(mid, report['series'][fact['seriesId']]['mapIds'])
            if mid in report['earlierStudyOverlap']:
                self.assertFalse(fact['target'])
                self.assertEqual(fact['usedBy'], ['1130710'])
        self.assertEqual(len(report['earlierTargets']), 5)
        self.assertEqual(sum(len(m['usedBy']) for m in report['maps'].values()), 101)

    def test_partial_registration_and_targets_require_new_review(self):
        facts = {'3':dict(seriesId='7', target=False, usedBy=['8'])}
        known = dict(mapIds=[], openDotaSeriesIds=[])
        self.assertEqual(audit.missing_exposure(facts,known), {'7':['3']})
        for registration in (dict(mapIds=['3']), dict(openDotaSeriesIds=['7'])):
            with patch.dict(known, registration), self.assertRaises(ValueError):
                audit.missing_exposure(facts,known)
        facts['3']['target'] = True
        with self.assertRaises(ValueError):
            audit.missing_exposure(facts,known)

    def test_dependencies_reject_ambiguous_sources_and_missing_valve_membership(self):
        tiers = {'9': dict(tier='premium')}
        games = {'1':dict(series='7', start=100, end=200, league='9', lobby=1, mode=2, seriesType=3),
                 '2':dict(series='8', start=300, end=400, league='9', lobby=1, mode=2, seriesType=3)}
        nodes = {'9':{g['series']:dict(mapIds=[k], nodeGroupId='2', nativeType=3) for k,g in games.items()}}
        packet = {'1':dict(seriesId='7', matchId='1', startedAtUs='100000000', completedAtUs='200000000', isPro=True)}
        rows = [dict(seriesKey='["opendota","8"]', startedAt='1970-01-01T00:05:00.000Z',
                     matchId='2', featureHistoryCutoffAtUs='300000000', historyIds=['1'])]
        owners = {'1':'7','2':'8'}
        def run(packets):
            return audit.dependencies(rows, tiers, games, nodes, owners, packets, {})
        self.assertEqual(run({'archive':packet})[1]['1']['usedBy'], ['8'])
        for packets in ({}, {'archive':packet,'extra':{'1':dict(packet['1'], isPro=False)}}):
            with self.assertRaises(ValueError):
                run(packets)
        with patch.dict(owners, {'1':'9'}), self.assertRaises(ValueError):
            run({'archive':packet})
