import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_late_pilot_builds import capture_url, check_series

PLAYERS = [dict(slot=i if i < 5 else 123 + i, heroId=i + 1) for i in range(10)]
MAPS = {
    str(i): dict(
        players=PLAYERS, seriesId=str(min(3, i)), startedAtUs=str(i * 10), completedAtUs=str(i * 10 + 1)
    )
    for i in range(1, 5)
}
PILOT = dict(name='fixture', seriesKey='3', earlierMatchIds=['1', '2'], targetMatchIds=['3', '4'])


class LatePilotTests(unittest.TestCase):
    def test_repeated_pairs_count_once(self):
        result = check_series(PILOT, MAPS, dict.fromkeys(MAPS, '100'))
        self.assertTrue(result['oneBuildForAllInputs'])
        self.assertTrue(result['wholeSeriesCovered'])
        for target in result['targets']:
            self.assertEqual(target['sameBuildPairs'], dict(radiantAlly=10, direAlly=10, opposing=25))

    def test_partial_history_on_matching_build_does_not_cover_a_whole_draft(self):
        maps = dict(MAPS)
        for mid, heroes in [
            ('1', [1, 2, 11, 12, 13, 6, 14, 15, 16, 17]),
            ('2', [6, 7, 18, 19, 20, 21, 22, 23, 24, 25]),
        ]:
            maps[mid] = {
                **MAPS[mid],
                'players': [dict(p, heroId=h) for p, h in zip(PLAYERS, heroes, strict=True)],
            }
        report = check_series(PILOT, maps, {'1': '100', '2': '101', '3': '100', '4': '101'})
        self.assertFalse(report['wholeSeriesCovered'])
        first, second = report['targets']
        self.assertEqual(first['sameBuildPairs'], dict(radiantAlly=1, direAlly=0, opposing=2))
        self.assertEqual(second['sameBuildPairs'], dict(radiantAlly=0, direAlly=1, opposing=0))
        for target in report['targets']:
            self.assertEqual(target['pairsBeforeBuildCheck'], dict(radiantAlly=1, direAlly=1, opposing=2))
            self.assertEqual(target['status'], 'different_build')

    def test_one_matching_witness_can_cover_series(self):
        for other in (None, '101'):
            result = check_series(PILOT, MAPS, {'1': '100', '2': other, '3': '100', '4': '100'})
            self.assertTrue(result['wholeSeriesCovered'])
            self.assertEqual(result['oneBuildForAllInputs'], None if other is None else False)
            self.assertEqual(result['targets'][0]['matchingWitnessIds'], ['1'])

    def test_unknown_header_and_proven_mismatch(self):
        result = check_series(PILOT, MAPS, {'1': '100', '2': '100', '3': None, '4': '101'})
        self.assertFalse(result['wholeSeriesCovered'])
        self.assertFalse(result['oneBuildForAllInputs'])
        self.assertEqual([t['status'] for t in result['targets']], ['unverified_build', 'different_build'])
        self.assertIsNone(result['targets'][0]['sameBuildPairs'])
        self.assertEqual(result['targets'][1]['sameBuildPairs'], dict(radiantAlly=0, direAlly=0, opposing=0))

    def test_witness_must_have_finished_before_target(self):
        with self.assertRaises(ValueError):
            check_series(
                PILOT,
                {**MAPS, '2': {**MAPS['2'], 'completedAtUs': MAPS['3']['startedAtUs']}},
                dict.fromkeys(MAPS, '100'),
            )

    def test_known_target_without_verified_witness(self):
        result = check_series(PILOT, MAPS, {'1': '100', '2': None, '3': '101', '4': '101'})
        for target in result['targets']:
            self.assertEqual(target['status'], 'unverified_build')
            self.assertIsNone(target['sameBuildPairs'])

    def test_transport_failure_is_distinct_from_missing_and_access_denied(self):
        url = 'http://replay413.dota2.com.cn/570/123_456.dem.bz2'
        for responses, status, count in [
            ([TimeoutError(), TimeoutError()], None, 2),
            ([TimeoutError(), {'status': 206}], 206, 2),
            ([{'status': 404}], 404, 1),
            ([HTTPError(url, 403, 'fixture', {}, None)], 403, 1),
        ]:
            with (
                self.subTest(status=status),
                patch('review_h3_late_pilot_builds.fetch_prefix', side_effect=responses),
            ):
                receipt = capture_url(url)
                self.assertEqual(receipt['status'], status)
                self.assertEqual(len(receipt['attempts']), count)
                if count == 2:
                    self.assertEqual(receipt['attempts'][0]['transportError'], 'TimeoutError')
                    self.assertEqual(receipt['attempts'][1]['url'], url.replace('http:', 'https:'))
        with patch(
            'review_h3_late_pilot_builds.fetch_prefix', side_effect=HTTPError(url, 429, 'fixture', {}, None)
        ):
            with self.assertRaises(HTTPError):
                capture_url(url)
