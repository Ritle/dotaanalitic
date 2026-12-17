from datetime import date
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'tools' / 'research'))
import review_h3_ti_spectral as review


class TiTimingTests(unittest.TestCase):
    def setUp(self):
        self.day = date(2026, 8, 11)
        self.lower = review.micros('2026-08-11T19:29:22Z')
        self.start = self.lower // review.SECOND
        self.leads = {k: ('19937', '91', self.day, self.day) for k in ('11', '12')}
        self.groups = {'91': ['11', '12']}
        self.rows = {'m'+k: dict(id=int(k), leagueId=19937, seriesId=91,
                                 startDateTime=self.start+i*100, durationSeconds=60)
                     for i, k in enumerate(self.leads)}

    def lookup(self, *, query=None, since=0, **changes):
        args = ' '.join(f'm{k}:match(id:{k}) {{ {review.FIELDS} }}' for k in self.leads)
        raw = json.dumps(dict(data=self.rows, **changes))
        r = dict(url='https://api.stratz.com/graphql', query=query or 'query H3Times { '+args+' }',
                 body=raw, sha256=review.digest(raw.encode()), fetchedAt='2026-08-12T00:00:00Z', status=200)
        return review.read_times(r, self.leads, self.groups, since)

    def test_day_filter_does_not_infer_start_from_finish(self):
        def group(s, ids, first, last):
            return dict(seriesId=s, mapIds=ids, dateFrom=first, dateThrough=last)
        editions = {'19937': dict(observedGroups=[
            group('90', ['10'], '2026-08-10', '2026-08-10'),
            group('91', ['11', '12'], '2026-08-10', '2026-08-11')]),
            '20026': dict(observedGroups=[])}
        groups, leads, earlier = review.select_groups(editions, {'11': {}}, self.lower)
        self.assertEqual(groups, self.groups)
        self.assertEqual(list(leads), ['12'])
        self.assertEqual(earlier, {'19937': 1})
        with self.assertRaises(ValueError):
            review.check_groups(groups, {}, {'protected': ({'11'}, set())})

    def test_search_uses_start_inclusive_and_never_promotes_a_build(self):
        self.rows['m11']['startDateTime'] -= 1
        maps = self.lookup()
        windows = [dict(build='b', startUs=self.lower+8*3600*review.SECOND)]
        first = review.assess(maps, windows, 8)
        self.assertEqual(first['secondsBeforeSearch'], {'11': 1})
        self.assertEqual(first['draftLookupIds'], ['12'])
        self.rows['m11']['startDateTime'] += 1
        maps = self.lookup()
        self.assertEqual(review.assess(maps, windows, 8)['draftLookupIds'], ['11', '12'])
        self.assertEqual(review.assess(maps, windows, 2)['draftLookupIds'], [])
        self.assertTrue(all(m['serverBuild'] is None and m['isPro'] is None for m in maps.values()))

    def test_invalid_time_or_user_data_cannot_pass(self):
        original = self.rows['m11']
        for field in (dict(id=13), dict(leagueId=20026), dict(seriesId=99), dict(durationSeconds=True),
                      dict(durationSeconds=0), dict(startDateTime=self.start-86400), dict(players=[]),
                      dict(didRadiantWin=False), dict(startDateTime=self.start+100)):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.rows['m11'] = {**original, **field}
                self.lookup()
        self.rows['m11'] = original
        self.rows['m12']['startDateTime'] += 86400
        with self.assertRaises(ValueError):
            self.lookup()

    def test_partial_or_stale_response_is_not_an_empty_search(self):
        with self.assertRaises(ValueError):
            self.lookup(errors=[dict(message='incomplete')])
        with self.assertRaises(ValueError):
            self.lookup(query='unapproved fields')
        with self.assertRaises(ValueError):
            self.lookup(since=review.micros('2026-08-12T00:00:01Z'))
        self.rows.pop('m12')
        with self.assertRaises(ValueError):
            self.lookup()

    def test_incomplete_group_or_null_response_stops_the_screen(self):
        for ids in ([], ['11'], ['11', '13'], ['12', '11'], ['11', '12', '12']):
            with self.subTest(ids=ids), self.assertRaises(ValueError):
                self.groups = {'91': ids}
                self.lookup()
        self.groups = {'91': ['11', '12']}
        self.rows = None
        with self.assertRaises(ValueError):
            self.lookup()

    def test_saved_result_has_no_drafts_or_promotion(self):
        packet = review.read_pinned(ROOT/'docs/evidence/s3-04-h3-ti-spectral.json', review.REPORT_SHA)
        self.assertEqual((packet['targetSeries'], packet['targetMaps']), (26, 67))
        self.assertEqual((len(packet['sourceGroups']), len(packet['sourceMaps'])), (3, 9))
        self.assertEqual(packet['finishDateOnlyFromAugust6'], {'19937': 18, '20026': 32})
        for result in packet['byMarginHours'].values():
            self.assertEqual(result['draftLookupIds'], [])
            self.assertEqual(set(result['secondsBeforeSearch']), set(packet['sourceMaps']))
        extended = packet['byMarginHours']['8']
        self.assertEqual(int(extended['searchFromInclusiveUs']), self.lower)
        self.assertEqual(min(extended['secondsBeforeSearch'].values()), 8020)
        self.assertEqual(extended['secondsBeforeSearch']['8940814613'], 8020)
        self.assertEqual(packet['verifiedCommon'], dict(maps=46, wholeSeries=23))
        for key in ('registeredMaps', 'requestedDrafts', 'queueChanged', 'targetOutcomesIncluded',
                    'trainingPerformed', 'independentEvaluation', 'calibrationMapsAdded',
                    'scoringPerformed', 'deployable'):
            self.assertFalse(packet[key])
        self.assertNotRegex(json.dumps(packet).lower(),
                            'token|password|steamid|playerid|accountid|heroid|radiantwin|teamawon|probability|https?://')
