from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_openers import (
    ACCEPT, DONORS, EXTRA, HOLD, PARENT, REPORT_SHA, SLOTS, SOURCES, TARGETS, digest, join,
    check_radiant_history, read_pinned, search_week,
)

ROOT = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


class OpenerTests(unittest.TestCase):
    def setUp(self):
        self.parent = read_pinned(ROOT / PARENT[0].name, PARENT[1])
        self.report = read_pinned(ROOT / 's3-04-h3-ewc-openers-calibration.json', REPORT_SHA)
        new = [r for r in self.report['rows'] if r['matchId'] in TARGETS[ACCEPT]]
        self.table = dict(orders=self.report['featureOrder'], rows=new)
        self.cutoff = int(new[0]['featureHistoryCutoffAtUs'])
        self.proof = self.report['historyEvidence']

    def test_append_only_without_held_pair_or_outcomes(self):
        r = self.report
        rows = join(self.parent, self.table, self.cutoff, self.proof)
        self.assertEqual(rows, r['rows'])
        self.assertEqual(self.parent['rows'], [x for x in rows if x['matchId'] not in TARGETS[ACCEPT]])
        self.assertEqual(r['addedCalibrationMapIds'], TARGETS[ACCEPT])
        self.assertEqual(r['verifiedCommon'], dict(maps=40, wholeSeries=20))
        self.assertEqual(r['remainingMaps'], 10)
        self.assertEqual(r['heldSeries'], HOLD)
        self.assertFalse(any(r[k] for k in ('deployable', 'trainingPerformed', 'strictEligibleMaps',
                                            'targetOutcomesIncluded', 'independentEvaluation', 'frozenH2Changed')))
        for key in ('accountId', 'playerId', 'radiantWin', 'teamAWon'):
            self.assertNotIn(key, json.dumps(r))

    def test_recovered_controls_and_opposite_sides(self):
        source = read_pinned(ROOT / SOURCES[0].name, SOURCES[1])
        self.assertEqual(source['guard'], self.report['guard'])
        for sid, ids in TARGETS.items():
            self.assertEqual(source['guardRequest'][sid], ids)
            self.assertIn(sid, source['guard']['eligible'])
            evidence = self.report['recovered'][sid]
            self.assertEqual(evidence['excludedSibling'], ids[1])
            self.assertEqual({evidence['targets'][m]['teamASide'] for m in ids}, {'radiant', 'dire'})
            a, b = [evidence['h2']['rows'][mid] for mid in ids]
            self.assertEqual(a['cutoffAtUs'], b['cutoffAtUs'])
            self.assertEqual(a['eloHistorySha256'], b['eloHistorySha256'])
            self.assertGreaterEqual(min(a['minimumPlayerMaps'], b['minimumPlayerMaps']), 5)

    def test_late_wrong_build_and_sibling_are_rejected(self):
        for bad in [dict(parsedDateTime=self.cutoff // 10**6), dict(statsDateTime=None),
                    dict(completedAtUs=str(self.cutoff)), dict(seriesId=ACCEPT), dict(serverBuild='6857')]:
            proof = deepcopy(self.proof)
            proof[EXTRA].update(bad)
            with self.assertRaises(ValueError):
                join(self.parent, self.table, self.cutoff, proof)

    def test_cannot_add_single_map_or_shift_second_cutoff(self):
        for bad in [dict(matchId=TARGETS[HOLD][1]), dict(featureHistoryCutoffAtUs=str(self.cutoff+1)),
                    dict(historyIds=DONORS[:-1]), dict(inputs=[0]*13)]:
            table = deepcopy(self.table)
            table['rows'][1].update(bad)
            with self.assertRaises(ValueError):
                join(self.parent, table, self.cutoff, self.proof)
        with self.assertRaises(ValueError):
            join(self.parent, dict(self.table, rows=self.table['rows'][:1]), self.cutoff, self.proof)

    def test_frozen_lookback_unknown_build_sibling_and_cutoff(self):
        players = [dict(slot=s, heroId=i+1, kills=0) for i, s in enumerate(SLOTS)]
        first = dict(seriesId=HOLD, startedAtUs='9000000000000', players=players)
        game = dict(seriesId='1', matchId='2', startedAtUs='2000000000000',
                    completedAtUs='2000100000000', players=players, isPro=True)
        archive = {'2': game, '3': dict(game, matchId='3', seriesId=HOLD),
                   '4': dict(game, matchId='4', completedAtUs=first['startedAtUs']),
                   '5': dict(game, matchId='5', isPro=False),
                   '6': dict(game, matchId='6', startedAtUs='1000000000000')}
        self.assertEqual(check_radiant_history(first, archive, {}), (1, 1, {}))
        with self.assertRaises(ValueError):
            check_radiant_history(first, archive, {'2': '6857'})

    def test_synthetic_week_includes_dire_pairs_but_never_opponents(self):
        first = dict(startedAtUs=str(800000*10**6), players=[dict(slot=s, heroId=i+1) for i, s in enumerate(SLOTS)])
        rows = [dict(total=108, match_id=str(i+1), leagueid='1', lobby_type=1, tier='premium',
                     start_time=700000+i, duration=100, slots=SLOTS, heroes=[1,6,7,8,9,2,10,11,12,13])
                for i in range(108)]
        rows[0].update(match_id='8885974297', heroes=[6,7,8,9,10,2,1,11,12,13])

        def check(build):
            body = json.dumps(dict(rows=rows, rowCount=108))
            receipt = dict(body=body, sha256=digest(body.encode()), fetchedAt='synthetic', query='synthetic')
            return search_week(receipt, first, {'8885974297': build})

        self.assertEqual(check('6852')['radiantPairSources'], {'8885974297': '6852'})
        with self.assertRaises(ValueError):
            check('6857')
        rows[1]['duration'] = 99999
        with self.assertRaises(ValueError):
            check('6852')
        rows.pop()
        with self.assertRaises(ValueError):
            check('6852')
