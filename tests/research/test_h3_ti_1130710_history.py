"""Small synthetic maps isolate the replacement filters from the private receipts."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'tools'/'research'))
import review_h3_ti_1130710_history as review


def game(mid, sid, start, end, heroes):
    return dict(matchId=mid, seriesId=sid, leagueId='9', isPro=True,
                startedAtUs=str(start * 10**6), completedAtUs=str(end * 10**6),
                players=[dict(slot=slot, heroId=h, kills=0)
                         for slot,h in zip([0,1,2,3,4,128,129,130,131,132], heroes, strict=True)])


def clock(parsed, stats):
    return dict(parsedDateTime=parsed, statsDateTime=stats, fetchedAt='2026-12-01T01:02:03Z')


class ReplacementTests(unittest.TestCase):
    def setUp(self):
        self.targets = [game('10','4',100,140,range(1,11)), game('11','4',200,260,range(11,21))]
        self.pool = {'1':game('1','1',10,20,range(1,11)), '2':game('2','2',25,45,range(11,21))}
        self.builds = {'1':'6902','2':'6902'}
        self.clocks = {'1':clock(21,22),'2':clock(49,60)}

    def run_check(self, start=0):
        return review.assess(self.targets, self.pool, self.builds, self.clocks, start)

    def test_strict_at_start_of_first_game_even_for_second_map(self):
        result = self.run_check()
        self.assertTrue(result['wholeSeriesCovered'])
        self.assertEqual(result['targets']['11']['pairs']['direAlly']['confirmed'], ['2'])
        for obs in (clock(100,90),clock(99,100),clock(101,102)):
            self.clocks['2'] = obs
            result = self.run_check()
            self.assertFalse(result['wholeSeriesCovered'])
            self.assertFalse(result['targets']['11']['covered'])
            self.assertEqual(result['targets']['11']['pairs']['direAlly']['late'], ['2'])

    def test_unknowns_are_separate_from_disproved_and_verified_builds(self):
        self.builds['2'] = '6901'
        result = self.run_check()
        self.assertEqual(result['targets']['11']['pairs']['direAlly']['otherBuildCount'], 1)
        del self.builds['2']
        for start, key in ((25, 'missingInWindow'), (26, 'missingEarlier')):
            result = self.run_check(start)
            self.assertFalse(result['wholeSeriesCovered'])
            self.assertEqual(result['targets']['11']['pairs']['direAlly'][key], ['2'])
        self.builds['2'] = '6902'
        self.clocks['2']['fetchedAt'] = None
        self.assertFalse(self.run_check()['wholeSeriesCovered'])
        self.clocks['2'] = clock(49,60)
        self.assertTrue(self.run_check(26)['wholeSeriesCovered'])

    def test_no_targets_as_donors_no_incomplete_series_no_unknown_kills_estimate(self):
        with self.assertRaises(ValueError):
            review.assess(self.targets[:1], self.pool, self.builds, self.clocks, 0)
        self.pool['2']['seriesId'] = '4'
        with self.assertRaises(ValueError):
            self.run_check()
        self.pool['2']['seriesId'] = '2'
        self.pool['2']['completedAtUs'] = '100000000'
        with self.assertRaises(ValueError):
            self.run_check()
        self.pool['2']['completedAtUs'] = '45000000'
        for p in self.pool['2']['players']:
            if p['slot'] >= 128:
                p['kills'] = None
        result = self.run_check()
        self.assertFalse(result['wholeSeriesCovered'])
        self.assertEqual(result['targets']['11']['heroesWithKills'], [5,0])

    def test_target_outcomes_do_not_affect_review(self):
        before = self.run_check()
        for row in self.targets:
            row['radiantWin'] = False
            for p in row['players']:
                p['kills'] = 999
        self.assertEqual(before, self.run_check())

    def test_block_whole_sibling_series_before_inspecting_its_draft(self):
        self.pool['1']['players'] = []
        splits = dict(originalMapTest=({'99'},set()))
        groups = {'1':{'1','99'}, '2':{'2'}}
        known = dict(mapIds=['2'],openDotaSeriesIds=['2'])
        kept, counts = review.screen_ids(self.pool, groups, splits, known, 100000000)
        self.assertEqual(kept, ['2'])
        self.assertEqual(counts['protected'], 1)
        with self.assertRaises(ValueError):
            review.screen_ids(self.pool, groups, {}, known, 100000000)

    def test_either_side_can_supply_a_dire_pair_but_enemies_cannot(self):
        target = self.targets[1]
        earlier = game('7','3',5,10,[16,17,25,26,27,18,19,30,31,32])
        self.assertEqual(review.dire_pairs(target, earlier), [(16,17),(18,19)])
        earlier['players'].reverse()
        self.assertEqual(review.dire_pairs(target, earlier), [(16,17),(18,19)])

    def test_unknown_clock_and_impossible_order_are_not_confirmations(self):
        self.clocks['2']['statsDateTime'] = None
        self.assertFalse(self.run_check()['wholeSeriesCovered'])
        self.clocks['2'] = clock(20,46)
        with self.assertRaises(ValueError):
            self.run_check()
        self.clocks['2'] = clock(49,60)
        self.clocks['2']['fetchedAt'] = '1970-01-01T00:00:55.000Z'
        with self.assertRaises(ValueError):
            self.run_check()

    def test_ninety_day_boundary_and_peer_reservation(self):
        cutoff = review.DAY_US*90 + 10*review.SECOND
        self.pool['2']['seriesId'] = review.ewc.ASSIGNED
        known = dict(mapIds=['1'],openDotaSeriesIds=['1'])
        selected, counts = review.screen_ids(self.pool, {'1':['1']}, {}, known, cutoff)
        self.assertEqual(selected, ['1'])
        self.assertEqual(counts['ownOrPeerSeries'], 1)
        self.assertEqual(review.screen_ids(self.pool, {'1':['1']}, {}, known, cutoff+1)[0], [])

    def test_pinned_scope_no_automatic_changes_to_calibration_or_release(self):
        path = Path(__file__).resolve().parents[2]/'docs/evidence/s3-04-h3-ti-1130710-history.json'
        snapshot = review.read_pinned(path, review.REPORT_SHA)
        self.assertEqual(snapshot['verifiedCommon'], dict(maps=42,wholeSeries=21))
        self.assertEqual(snapshot['strictSeparationOnly'], dict(maps=40,wholeSeries=20, excludedSeries=['1130710']))
        self.assertFalse(any(snapshot[k] for k in ('wholeSeriesCovered','calibrationChanged','scoringPerformed',
                                                  'targetOutcomesIncluded','trainingPerformed',
                                                  'independentEvaluation','deployable')))
        counts = snapshot['archiveCounts']
        self.assertEqual(counts['inWindow'], sum(v for k,v in counts.items() if k != 'inWindow'))
        self.assertEqual(sum(snapshot['reviewedByLeague'].values()), counts['reviewed'])
        self.assertEqual(sum(snapshot['mapsByStatus'].values()), counts['reviewed'])
        mid = snapshot['targetMapIds'][1]
        decisive = snapshot['targets'][mid]['pairs']['direAlly']
        self.assertEqual(decisive['confirmed'] + decisive['missingInWindow'], [])
        self.assertEqual(set(decisive['late']), set(snapshot['secondMapDireLate']))
        self.assertEqual(snapshot['patchControl']['verifiedDistinctBuilds'], ['6869','6872','6902'])
        self.assertEqual(snapshot['patchControl']['inferredBuilds'], 0)
        for k, v in snapshot['secondMapDireLate'].items():
            self.assertEqual(v['build'], snapshot['build'])
            self.assertGreaterEqual(v['statsAtUnix'], snapshot['planningWindow']['endExclusive'])
            self.assertNotIn(k, snapshot['confirmedIds'])
