import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_1win_1127423 import (
    BUILD, CUTOFF_US, IDS, PC2_CLOCK, REPORT_SHA, SELECTED, SID,
    check_times, digest, history_and_witnesses, metadata, prior, read_pinned,
)

EVIDENCE = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'
START = CUTOFF_US // 10**6


def synthetic(mid, sid, heroes, start=START-1200, end=START-600):
    return dict(matchId=mid, seriesId=sid, leagueId='19917', isPro=True,
                startedAtUs=str(start * 10**6), completedAtUs=str(end * 10**6),
                players=[dict(slot=k, heroId=h) for k, h in zip(prior.SLOTS, heroes, strict=True)])


def batch(**changes):
    row = dict(id=123, seriesId=25, leagueId=19917, startDateTime=START-1200, gameVersionId=189,
               parsedDateTime=START+1, statsDateTime=START+5)
    body = json.dumps(dict(data={'m123': dict(row, **changes)}))
    query = ('query H3Processing { m123:match(id:123) { id seriesId leagueId startDateTime '
             'parsedDateTime statsDateTime gameVersionId } }')
    return dict(query=query, url='https://api.stratz.com/graphql', fetchedAt=SELECTED,
                status=200, body=body, sha256=digest(body.encode()))


class OneWinProcessingTests(unittest.TestCase):
    def setUp(self):
        self.m = synthetic('123', '25', [12, 13, 14, 15, 16, 1, 2, 17, 18, 19])
        self.pool = {'123': self.m}

    def test_both_maps_use_first_start_and_include_a_previous_dire_pair(self):
        for i, mid in enumerate(IDS):
            self.pool[mid] = synthetic(mid, SID, range(1, 11), START+3000*i, START+3000*i+2400)
        for key, offset in [('124', 0), ('125', 10)]:
            self.pool[key] = dict(self.m, matchId=key, completedAtUs=str((START+offset)*10**6))
        self.pool['126'] = dict(self.m, matchId='126', seriesId=SID)
        self.pool['127'] = synthetic('127', '27', [1, 13, 14, 15, 16, 2, 12, 17, 18, 19])
        earlier, pairs = history_and_witnesses(self.pool)
        self.assertEqual(set(earlier), {'123', '127'})
        self.assertEqual(pairs, {k: ['123'] for k in IDS})
        self.m['isPro'] = False
        with self.assertRaises(ValueError):
            history_and_witnesses(self.pool)

    def test_bound_metadata_only(self):
        self.assertEqual(metadata(batch(), ['123'], self.pool)['123']['statsDateTime'], START+5)
        for bad in [dict(id=124), dict(seriesId=26), dict(startDateTime=START), dict(leagueId=20009),
                    dict(gameVersionId=188), dict(winner=1)]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                metadata(batch(**bad), ['123'], self.pool)
        for r in [dict(batch(), sha256='0'*64), dict(batch(), status=429), dict(batch(), query='')]:
            with self.assertRaises(ValueError):
                metadata(r, ['123'], self.pool)
        with self.assertRaises(ValueError):
            metadata(batch(), ['123', '124'], self.pool)

    def test_strict_cutoff_and_new_timely_evidence_stops_the_negative_report(self):
        for parsed, stats in [(START, START-5), (START-1, START), (START, START)]:
            check_times(self.m, dict(parsedDateTime=parsed, statsDateTime=stats), SELECTED)
        with self.assertRaisesRegex(ValueError, 'Timely witness'):
            check_times(self.m, dict(parsedDateTime=START-2, statsDateTime=START-1), SELECTED)

    def test_missing_or_impossible_times_are_not_evidence_of_late_processing(self):
        for bad in [None, False, START-601, 2_000_000_000, '0']:
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, 'impossible'):
                check_times(self.m, dict(parsedDateTime=bad, statsDateTime=START+1), SELECTED)
        with self.assertRaises(ValueError):
            check_times(self.m, dict(statsDateTime=START+1), SELECTED)

    def test_all_witnesses_are_checked_including_the_pc2_clock(self):
        r = read_pinned(EVIDENCE / 's3-04-h3-1win-1127423-readiness.json', REPORT_SHA)
        plan = read_pinned(EVIDENCE / 's3-04-h3-1win-1127656-readiness.json', prior.REPORT_SHA)['reserve']
        self.assertEqual(r['prior24h'], plan['singleSources'])
        self.assertEqual(r['requiredDonorBuilds'], dict.fromkeys(plan['neededForPairs'], BUILD))
        self.assertEqual(r['targetBuild'], BUILD)
        self.assertEqual(r['explorer']['leagues'], {'19917': 34, '20009': 28})
        pairs = r['radiantAllyWitnesses']
        self.assertEqual([len(pairs[t]) for t in IDS], [4, 3])
        self.assertEqual(set(r['processing']), set(plan['neededForPairs']).union(*pairs.values()))
        self.assertEqual(len(r['processing']), 8)
        self.assertIn(PC2_CLOCK, pairs[IDS[1]])
        for row in r['processing'].values():
            self.assertLess(int(row['completedAtUs']), CUTOFF_US)
            self.assertGreater(min(row['parsedDateTime'], row['statsDateTime']), START)

    def test_frozen_parent_and_exposure_limits(self):
        r = read_pinned(EVIDENCE / 's3-04-h3-1win-1127423-readiness.json', REPORT_SHA)
        parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', prior.PARENT)
        self.assertEqual((r['seriesId'], r['mapIds'], r['cutoffAtUs']), (SID, IDS, str(CUTOFF_US)))
        self.assertEqual(r['verifiedCommon'], parent['verifiedCommon'])
        self.assertEqual((r['calibrationMapsAdded'], r['remainingMaps']), (0, 4))
        self.assertFalse(r['guard']['liveIndependentClaimsVerified'])
        self.assertEqual(len(r['guard']['witnessMapsAbsent']), 6)
        self.assertFalse(set(IDS).intersection(row['matchId'] for row in parent['rows']))
        self.assertFalse(any(r[k] for k in ('trainingPerformed', 'targetOutcomesIncluded',
                                           'independentEvaluation', 'scoringPerformed', 'deployable')))
        for name in ('winner', 'teamAWon', 'radiantWin', 'playerId', 'accountId', 'bytesBase64', 'rawBody'):
            self.assertNotIn(name, json.dumps(r))
