import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools' / 'research'))
import review_h3_ewc_spectral as review


def game(mid, sid, start, heroes):
    return dict(matchId=mid, seriesId=sid, startedAtUs=str(start * 10**6),
                completedAtUs=str((start+10) * 10**6), parsedDateTime=start+12, statsDateTime=start+13,
                players=[dict(slot=k, heroId=h) for k, h in zip(review.spectral.SLOTS, heroes, strict=True)])


class EwcSpectralTests(unittest.TestCase):
    def setUp(self):
        self.target = game('101', '30', 300, range(1, 11))
        self.ally = game('201', '20', 100, [1, 2, 31, 32, 33, 6, 7, 34, 35, 36])
        self.versus = game('202', '20', 150, [9, 41, 42, 43, 44, 3, 45, 46, 47, 48])

    def compare(self, *, builds=('a', 'a'), cutoff=200, archived=False):
        maps = {'101': self.target, '201': self.ally, '202': self.versus}
        options = {'101': {'a', 'b'}, '201': {builds[0]}, '202': {builds[1]}}
        extra = {'202'} if archived else {'201', '202'}
        return review.compare_map(self.target, cutoff * 10**6, maps, options, maps, extra)

    def test_opposing_orientation_follows_target_and_excludes_allies(self):
        self.assertEqual(review.matching_pairs(self.versus, self.target, 'opposing'), [[3, 9]])
        self.assertEqual(review.matching_pairs(self.versus, self.target, 'direAlly'), [])
        for p in self.versus['players']:
            p['slot'] ^= 128
        self.assertEqual(review.matching_pairs(self.versus, self.target, 'opposing'), [[3, 9]])

    def test_different_builds_cannot_fill_the_same_target(self):
        # The two ally pairs also give four opposing pairs. Isolate allies on one side at a time.
        self.ally['players'][5]['heroId'] = 51
        self.ally['players'][6]['heroId'] = 52
        self.assertEqual(self.compare()['after'], 1)
        separate = self.compare(builds=('a', 'b'))
        self.assertEqual(separate['after'], 2)
        self.assertEqual(separate['commonGaps'], ['direAlly'])
        self.assertEqual(set(separate['leadsByBuild']), {'a', 'b'})

    def test_same_series_finished_or_processed_at_cutoff_and_late_clock_excluded(self):
        self.assertEqual(self.compare()['after'], 0)
        self.versus['seriesId'] = '30'
        for change in (dict(seriesId='30'), dict(completedAtUs='200000000'),
                       dict(parsedDateTime=200), dict(statsDateTime=201)):
            self.ally = dict(game('201', '20', 100, range(1, 11)), **change)
            with self.subTest(change=change):
                self.assertEqual(self.compare()['after'], 3)
        with self.assertRaises(ValueError):
            self.compare(cutoff=301)

    def test_covered_archive_condition_is_not_a_lead(self):
        row = self.compare(archived=True)
        self.assertEqual((row['before'], row['after']), (0, 0))
        self.assertEqual(row['leadsByBuild'], {})

    def test_partial_series_and_missing_processing_evidence(self):
        opening = game('100', '30', 200, range(50, 60))
        row = dict(mapIds=['100', '101'], cutoffAtUs=opening['startedAtUs'])
        maps = {'100': opening, '101': self.target, '201': self.ally}
        options = {k: {'x'} for k in maps}
        def compare(clocks):
            return review.compare_series(row, maps, options, clocks, {'201'})
        self.assertEqual(compare(maps)['after'], 3)
        self.assertEqual(list(compare(maps)['improvements']), ['101'])
        with self.assertRaises(ValueError):
            compare({})
        self.ally['statsDateTime'] = 201
        self.assertEqual(compare(maps)['after'], 6)
        row['cutoffAtUs'] = self.target['startedAtUs']
        with self.assertRaises(ValueError):
            compare(maps)

    def test_header_hints_use_half_open_intervals_and_never_overwrite_builds(self):
        pool = {'201': self.ally, '202': self.versus}
        builds = {'201': '6852', '202': '6854'}
        hints = review.early_hints(pool, builds)
        self.assertEqual(hints[0]['endUs'], 100000001)
        self.assertEqual(review.ewc.build_options('201', pool, builds, hints, 8), {'6852'})
        with self.assertRaises(ValueError):
            review.early_hints(pool, {'201': '6852'})

    def test_evidence_keeps_unregistered_history_out_of_the_queue(self):
        r = review.read_pinned(ROOT/'docs/evidence/s3-04-h3-ewc-spectral.json', review.REPORT_SHA)
        self.assertEqual((r['stratzDrafts'], r['sourceGroups'], r['targetMaps'], r['targetSeries']), (36, 15, 89, 42))
        for margin, before, after in [('2', 152, 150), ('8', 145, 138)]:
            run = r['byMarginHours'][margin]
            self.assertNotIn(review.ewc.ASSIGNED, run['series'])
            self.assertEqual((run['minimumGapsBefore'], run['minimumGapsWithEpl']), (before, after))
            self.assertEqual(run['wholeSeriesLeads'], [])
            self.assertTrue(all(v['after'] > 0 for v in run['series'].values()))
        self.assertEqual(r['byMarginHours']['2']['improvedSeries'], ['1118338', '1119683'])
        self.assertEqual(len(r['byMarginHours']['8']['improvedSeries']), 7)
        self.assertEqual(len(r['candidates']), 4)
        for k, m in r['sourceMaps'].items():
            self.assertIsNone(m['isPro'])
            self.assertIsNone(m['serverBuild'])
            self.assertIs(m['replayLocatorAvailable'], False if k in r['candidates'] else None)
        self.assertEqual(r['verifiedCommon'], dict(maps=46, wholeSeries=23))
        for key in ('registeredMaps', 'targetOutcomesIncluded', 'trainingPerformed', 'scoringPerformed',
                    'independentEvaluation', 'queueChanged', 'calibrationMapsAdded', 'deployable'):
            self.assertFalse(r[key])
        self.assertNotRegex(json.dumps(r).lower(),
                            'token|password|steamid|accountid|playerid|radiantwin|teamawon|probability|https?://')
