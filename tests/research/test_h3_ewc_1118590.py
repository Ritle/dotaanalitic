from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_1118590 import (
    DONORS, GUARD, IDS, PREVIOUS, REPORT_SHA, SID, SOURCES, join, processed_before, read_pinned, validate_series,
)

ROOT = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


class EwcHistoryTests(unittest.TestCase):
    def setUp(self):
        self.parent = read_pinned(ROOT / 's3-04-h3-ewc-openers-calibration.json', PREVIOUS)
        self.report = read_pinned(ROOT / 's3-04-h3-ewc-1118590-calibration.json', REPORT_SHA)
        rows = [r for r in self.report['rows'] if r['matchId'] in IDS]
        self.table = dict(orders=self.report['featureOrder'], rows=rows)
        self.cutoff = int(self.report['commonCutoffAtUs'])

    def test_only_two_new_targets_no_labels_or_private_fields(self):
        r = self.report
        rows = join(self.parent, self.table, self.cutoff)
        self.assertEqual(rows, r['rows'])
        self.assertEqual([x for x in rows if x['matchId'] not in IDS], self.parent['rows'])
        self.assertEqual(r['verifiedCommon'], dict(maps=42, wholeSeries=21))
        self.assertEqual(r['remainingMaps'], 8)
        self.assertFalse(any(r[k] for k in ('deployable', 'trainingPerformed', 'targetOutcomesIncluded',
                                            'strictEligibleMaps', 'independentEvaluation', 'frozenH2Changed')))
        for key in ('accountId', 'playerId', 'radiantWin', 'teamAWon'):
            self.assertNotIn(key, json.dumps(r))

    def test_each_history_map_once_and_never_a_target(self):
        src = read_pinned(ROOT / SOURCES[0].name, SOURCES[1])
        scope = read_pinned(ROOT / 's3-04-h3-ewc-1118590-scope.json', src['scopeSha256'])
        early = self.report['earlyMaps']['history']
        self.assertEqual(len(early), 8)
        self.assertEqual(set(early), set(src['receipts']))
        self.assertEqual(set(early), {m for ids in scope['history'].values() for m in ids})
        self.assertFalse(set(early).intersection(r['matchId'] for r in self.report['rows']))
        self.assertFalse(set(early).intersection(DONORS))
        self.assertEqual(GUARD, self.report['guard'])
        self.assertTrue(set(scope['history']) | {SID} <= set(GUARD['eligible']))
        for m in [*early.values(), *self.report['historyEvidence'].values()]:
            self.assertTrue(processed_before(m, self.cutoff))
            self.assertFalse(processed_before(dict(m, statsDateTime=self.cutoff//10**6), self.cutoff))

    def test_dual_identity_replay_recovers_all_ten(self):
        a,b = [self.report['recovered']['rows'][mid] for mid in IDS]
        self.assertEqual(a['eloHistorySha256'], b['eloHistorySha256'])
        for r, slots in [(a,[1,2,4]), (b,[129,130,132])]:
            self.assertEqual([p['slot'] for p in r['deficits']], slots)
            self.assertEqual([(p['before'],p['after']) for p in r['deficits']], [(0,8),(0,8),(4,12)])
            for result, n in [(r,1631), (r['pc2Control'],1614)]:
                self.assertEqual(result['before']['playersMeetingMinimum'], 7)
                self.assertEqual(result['after']['playersMeetingMinimum'], 10)
                self.assertEqual(result['after']['minimumPlayerMaps'], 8)
                self.assertEqual(result['before']['nRaw'], n)
                self.assertEqual(result['after']['nRaw'], n+8)
            self.assertEqual(r['pc2Control']['omittedMaps'], 17)

    def test_reject_partial_pair_wrong_side_build_or_leakage(self):
        for bad in [dict(teamASide='dire'), dict(matchId=IDS[0]), dict(serverBuild='6857'),
                    dict(featureHistoryCutoffAtUs=str(self.cutoff+1)), dict(historyIds=[IDS[0],*DONORS])]:
            table = deepcopy(self.table)
            table['rows'][1].update(bad)
            with self.assertRaises(ValueError):
                join(self.parent, table, self.cutoff)
        with self.assertRaises(ValueError):
            join(self.parent, dict(self.table, rows=self.table['rows'][:1]), self.cutoff)

    def test_synthetic_qualifier_requires_two_wins_before_cutoff(self):
        ids = ['11','12']
        bracket = dict(info=dict(end_timestamp=1783598788), series_infos=[
            dict(series_id=8, series_type=1, start_time=1, match_ids=ids, team_id_1=1, team_id_2=2)])
        games = {k:dict(radiant_team_id=1, dire_team_id=2, radiant_win=True, game_mode=2) for k in ids}

        def synthetic_details(g, group, mid, scope, now):
            return dict(startedAtUs=g.get('start', int(mid)*10), completedAtUs=g.get('end',int(mid)*10+1)), None
        with patch('review_h3_ewc_1118590.map_details', side_effect=synthetic_details):
            self.assertEqual(list(validate_series('8', ids, bracket, games, '19699')), ids)
            for bad in [dict(radiant_win=False), dict(start=111), dict(end=self.cutoff), dict(game_mode=1)]:
                with self.assertRaises(ValueError):
                    validate_series('8', ids, bracket, {'11':games['11'], '12':dict(games['12'], **bad)}, '19699')
            with self.assertRaises(ValueError):
                validate_series('8', ids[::-1], bracket, games, '19699')
