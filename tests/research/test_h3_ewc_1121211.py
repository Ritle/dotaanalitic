import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_1121211 import (
    BUILD, END, PARENT, REPORT_SHA, SLOTS, digest, missing_pair, read_pinned, verified_page,
)

EVIDENCE = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


def synthetic_map(mid, sid, start, heroes):
    return dict(matchId=mid, seriesId=sid, isPro=True, startedAtUs=str(start * 10**6),
                completedAtUs=str((start + 500) * 10**6),
                players=[dict(slot=k, heroId=h) for k, h in zip(SLOTS, heroes, strict=True)])


def receipt(rows):
    body = json.dumps(dict(rows=rows, rowCount=len(rows)))
    return dict(body=body, sha256=digest(body.encode()), fetchedAt='2026-12-17T15:02:59Z')


class EwcReserveTests(unittest.TestCase):
    def setUp(self):
        self.target = synthetic_map('30', '3', END + 200, range(1, 11))
        self.earlier = synthetic_map('10', '1', END - 1000, [6, 9, 20, 21, 22, 4, 1, 23, 24, 25])
        self.pool = {'10': self.earlier}
        self.builds = {'10': '6859', '30': BUILD}

    def gap(self, side='radiantAlly'):
        return missing_pair(self.pool, self.target, side, self.builds, END * 10**6)

    def test_pairs_can_switch_sides_and_cannot_cross_the_river(self):
        self.assertEqual(self.gap()['matches']['10']['heroPairs'], [[1, 4]])
        self.assertEqual(self.gap('direAlly')['matches']['10']['heroPairs'], [[6, 9]])
        self.earlier['players'][0]['heroId'] = 2
        self.assertEqual(self.gap()['matches']['10']['heroPairs'], [[1, 4]])

    def test_never_dismiss_a_matching_or_unchecked_alternative(self):
        self.pool['11'] = dict(self.earlier, matchId='11')
        for build in (None, '', BUILD):
            self.builds['11'] = build
            with self.subTest(build=build), self.assertRaises(ValueError):
                self.gap()

    def test_second_target_cannot_use_late_history_or_own_series(self):
        for bad in [dict(completedAtUs=str(END * 10**6)), dict(seriesId='3'), dict(isPro=False)]:
            self.pool['10'] = dict(self.earlier, **bad)
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.gap()

    def test_source_must_be_complete_and_match_frozen_slots(self):
        row = dict(match_id='10', series_id='1', leagueid='19785', tier='professional', lobby_type=1,
                   game_mode=2, start_time=END - 1000, duration=500, total=1,
                   heroes=[p['heroId'] for p in self.earlier['players']], slots=SLOTS)
        self.assertEqual(verified_page(receipt([row]), self.pool), self.pool)
        for bad in [dict(total=2), dict(heroes=row['heroes'][::-1]), dict(slots=SLOTS[::-1]), dict(tier='excluded'),
                    dict(series_id='1121211'), dict(duration=1000), dict(game_mode=1), dict(heroes=[1]*10)]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                verified_page(receipt([dict(row, **bad)]), self.pool)
        with self.assertRaises(ValueError):
            verified_page(receipt([dict(row, total=2)] * 2), self.pool)

    def test_two_complete_series_deferred_and_no_target_outcomes(self):
        report = read_pinned(EVIDENCE / 's3-04-h3-ewc-1121211-readiness.json', REPORT_SHA)
        parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', PARENT)
        self.assertEqual(report['inputs']['parent'], PARENT)
        self.assertEqual(report['verifiedCommon'], parent['verifiedCommon'])
        self.assertEqual(report['remainingMaps'], 4)
        self.assertEqual(set(report['series']), {'1121211', '1120911'})
        for sid, position, key, n, ids in [('1121211', 1, 'radiantAlly', 22, {'8896380183'}),
                                           ('1120911', 0, 'direAlly', 18, {'8896140998', '8896486914'})]:
            case = report['series'][sid]
            self.assertEqual((case['frozenH2Maps'], case['earlierMaps']), (2, n))
            self.assertFalse(set(case['mapIds']).intersection(r['matchId'] for r in parent['rows']))
            gap = case['necessaryPairGap']
            self.assertEqual((gap['mapId'], gap['required'], gap['eligible']), (case['mapIds'][position], key, 0))
            self.assertEqual(set(gap['matches']), ids)
            self.assertEqual({report['headerBuilds'][m] for m in ids}, {'6859'})
            self.assertEqual({report['headerBuilds'][m] for m in case['mapIds']}, {BUILD})
        self.assertFalse(any(report[k] for k in ('trainingPerformed', 'independentEvaluation', 'targetOutcomesIncluded',
                                                 'scoringPerformed', 'deployable', 'calibrationMapsAdded')))
        for name in ('accountId', 'playerId', 'radiantWin', 'teamAWon', 'bytesBase64', 'winner'):
            self.assertNotIn(name, json.dumps(report))
