import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools' / 'research'))
import review_h3_1win_lunar as screen


def case(ids, build, *sources):
    return dict(mapIds=ids, missingTargetHeaders=[] if build else ids,
                gaps=[dict(mapId=ids[0], targetBuild=build, kind='radiantAlly',
                           otherUnverified=0, lunarIds=list(sources))])


def game(series, start):
    slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
    return dict(seriesId=series, startedAtUs=str(start * 10**6), completedAtUs=str((start+10) * 10**6),
                parsedDateTime=start+12, statsDateTime=start+14,
                players=[dict(slot=k, heroId=h) for h, k in enumerate(slots, 1)])


class LunarSearchTests(unittest.TestCase):
    def setUp(self):
        self.series = {'a': case(['1', '2'], '6882', '8'),
                       'b': case(['3', '4', '5'], '6884', '8')}
        self.allowed = {'8': ['6882', '6884']}

    def maximum(self, **args):
        return screen.maximum(self.series, self.allowed, 4, **args)

    def test_one_map_cannot_take_different_builds_for_separate_series(self):
        result = self.maximum()
        self.assertEqual((result['maxMaps'], result['maxWholeSeries']), (3, 1))
        self.assertIsNone(result['minimumSourcesForDeficit'])
        self.assertEqual(result['exampleForMaxMaps'], dict(seriesIds=['b'], assumedBuilds={'8': '6884'}))
        self.series['b']['gaps'][0]['targetBuild'] = '6882'
        self.assertEqual(self.maximum()['maxMaps'], 5)
        self.assertEqual(self.maximum()['minimumSourcesForDeficit'], 1)

    def test_different_sources_can_resolve_conflict_without_double_counting(self):
        self.series['b']['gaps'][0]['lunarIds'].append('9')
        self.allowed['9'] = ['6884']
        r = self.maximum()
        self.assertEqual((r['assignmentsChecked'], r['maxMaps'], r['minimumSourcesForDeficit']), (6, 5, 2))
        self.assertEqual(r['exampleForMaxMaps']['assumedBuilds'], {'8': '6882', '9': '6884'})
        self.assertEqual(screen.maximum(self.series, dict(reversed(self.allowed.items())), 4), r)

    def test_last_map_gap_or_unconfirmed_header_holds_the_entire_series(self):
        self.series['b']['gaps'].append(dict(mapId='5', kind='direAlly', targetBuild='6884',
                                            lunarIds=[], otherUnverified=1))
        self.assertEqual(self.maximum()['maxMaps'], 2)
        self.assertEqual(self.maximum(grant_pending=True)['maxMaps'], 3)
        self.series['b']['gaps'][-1]['otherUnverified'] = 0
        self.assertEqual(self.maximum(grant_pending=True)['maxMaps'], 2)
        self.series['a']['missingTargetHeaders'] = ['2']
        self.assertEqual(self.maximum()['maxMaps'], 0)
        self.series['a'] = case(['1', '2'], None, '8')
        self.assertEqual(self.maximum(grant_pending=True)['maxMaps'], 0)

    def test_repeated_targets_or_source_target_overlap_fail_closed(self):
        for mid in ('1', '8'):
            self.series['b']['mapIds'][-1] = mid
            with self.subTest(mid=mid), self.assertRaises(ValueError):
                self.maximum()
        with self.assertRaises(ValueError):
            screen.maximum({'a': self.series['a']}, {'8': ['6882', '6882']}, 4)

    def test_candidate_dates_are_lower_inclusive_and_upper_exclusive(self):
        maps = {str(t): dict(startedAtUs=str(t), serverBuild=None) for t in (9, 10, 20, 21)}
        windows = {'6882': dict(fromUs='10', untilUs='21'), '6884': dict(fromUs='20', untilUs=None)}
        self.assertEqual(screen.options(maps, windows),
                         {'9': [], '10': ['6882'], '20': ['6882', '6884'], '21': ['6884']})
        self.assertTrue(all(m['serverBuild'] is None for m in maps.values()))

    def test_starts_and_both_processing_times_respect_first_map_cutoff(self):
        target = game('a', 250)
        def hits(start=100, **fields):
            row = dict(game('x', start), **fields)
            return screen.sources_for(target, 'radiantAlly', {'8': row}, 100*10**6, 200*10**6)
        self.assertEqual(hits(), ['8'])
        self.assertEqual(hits(99), [])
        self.assertEqual(hits(seriesId='a'), [])
        for change in (dict(completedAtUs='200000000'), dict(parsedDateTime=200), dict(statsDateTime=201)):
            self.assertEqual(hits(**change), [])

    def test_only_appropriate_side_is_shown_for_an_ally_gap(self):
        game_a = game('a', 300)
        game_a['players'].reverse()
        self.series['a']['gaps'][0]['kind'] = 'direAlly'
        result = screen.unresolved_pairs({'a': self.series['a']}, {'8': ['6884']}, {'1': game_a})
        self.assertEqual(result['a'][0]['heroIds'], [6, 7, 8, 9, 10])
        self.assertEqual(result['a'][0]['possibleLunarIds'], [])

    def test_asgard_requires_separate_proof_and_still_leaves_two_maps_missing(self):
        previous = screen.read_pinned(ROOT/'docs/evidence/s3-04-h3-1win-asgard.json', screen.asgard.REPORT_SHA)
        r = screen.read_pinned(ROOT/'docs/evidence/s3-04-h3-1win-lunar.json', screen.REPORT_SHA)
        sid, mid, source = '1127050', '8927232410', '8926229092'
        earlier = previous['series'][sid]
        series = r['targetSeries']
        current = series[sid]
        for key in ('mapIds', 'cutoffAtUs'):
            self.assertEqual(earlier[key], current[key])
        alternatives = [(s, g['mapId'], g['kind'], k) for s in series
                        for g in previous['series'][s]['blockingGaps']
                        for k, status in g['alternatives'].items() if status == 'unverified']
        self.assertEqual(alternatives, [(sid, mid, 'radiantAlly', source)])
        self.assertIn(source, previous['unconfirmedIds'])
        self.assertTrue(screen.processed_before(previous['additionalClocks'][source], int(current['cutoffAtUs'])))
        gap, = [g for g in current['gaps'] if (g['mapId'], g['kind']) == (mid, 'radiantAlly')]
        self.assertEqual(previous['checkedBuilds'][source], gap['targetBuild'])
        allowed = r['simulations']['extended']['possibleBuilds']
        self.assertEqual(screen.maximum(series, allowed, r['remainingMaps'])['maxMaps'], 0)
        # Grant only this Radiant pair, leaving every other requirement unchanged.
        hypothetical = {**series, sid: dict(current, gaps=[g for g in current['gaps'] if g != gap])}
        result = screen.maximum(hypothetical, allowed, r['remainingMaps'])
        self.assertEqual((result['maxWholeSeries'], result['maxMaps']), (1, 2))
        self.assertEqual(result['exampleForMaxMaps'], dict(seriesIds=[sid], assumedBuilds={'8923594410': '6882'}))
        self.assertIsNone(result['minimumSourcesForDeficit'])

    def test_frozen_evidence_is_a_bound_and_not_a_calibration_increment(self):
        r = screen.read_pinned(ROOT/'docs/evidence/s3-04-h3-1win-lunar.json', screen.REPORT_SHA)
        self.assertEqual(len(r['sourceMaps']), 5)
        self.assertEqual(sum(len(s['mapIds']) for s in r['targetSeries'].values()), 19)
        self.assertEqual(r['verifiedCommon'], dict(maps=46, wholeSeries=23))
        for m in r['sourceMaps'].values():
            self.assertIsNone(m['isPro'])
            self.assertIsNone(m['serverBuild'])
        scenarios = r['simulations']
        for name in ('base', 'extended', 'unrestricted6884'):
            self.assertEqual(scenarios[name]['lunarOnly']['maxWholeSeries'], 0)
        self.assertEqual(scenarios['extended']['grantAllPending']['maxMaps'], 0)
        self.assertEqual(scenarios['extended']['possibleBuilds']['8921925549'], [])
        labels = scenarios['unrestricted']['lunarOnly']
        self.assertEqual((labels['assignmentsChecked'], labels['maxMaps']), (243, 5))
        self.assertEqual(labels['exampleForMaxMaps']['seriesIds'], ['1127050', '1127197'])
        self.assertEqual(labels['exampleForMaxMaps']['assumedBuilds'],
                         {'8921925549': '6882', '8923594410': '6882'})
        self.assertEqual(scenarios['unrestricted']['grantAllPending']['maxMaps'], 12)
        for key in ('newProviderRequests', 'queueChanged', 'targetOutcomesIncluded', 'calibrationMapsAdded',
                    'trainingPerformed', 'scoringPerformed', 'independentEvaluation', 'deployable'):
            self.assertFalse(r[key])
        self.assertNotRegex(json.dumps(r).lower(),
                            'token|password|steamid|accountid|playerid|radiantwin|teamawon|probability|https?://')
