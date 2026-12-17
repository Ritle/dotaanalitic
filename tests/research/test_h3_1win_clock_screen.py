from datetime import datetime, timezone
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_1win_clock_screen import REPORT_SHA, SLOTS, add_clock, read_pinned, screen

EVIDENCE = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'


def synthetic_map(mid, sid, start, end):
    return dict(matchId=mid, seriesId=sid, leagueId='10', isPro=True,
                startedAtUs=str(start * 10**6), completedAtUs=str(end * 10**6),
                players=[dict(slot=k, heroId=h) for k, h in zip(SLOTS, range(1, 11), strict=True)])


def at(second):
    return datetime.fromtimestamp(second, timezone.utc).isoformat()


class HistoryScreenTests(unittest.TestCase):
    def setUp(self):
        self.ids = ['101', '102']
        self.pool = {'101': synthetic_map('101', '11', 200, 300),
                     '102': synthetic_map('102', '11', 400, 500),
                     '99': synthetic_map('99', '9', 50, 100)}
        self.clocks = {}
        self.record = dict(parsedDateTime=110, statsDateTime=120, fetchedAt=at(600))
        self.builds = {}

    def decide(self, **clock):
        if clock:
            add_clock(self.clocks, self.pool, '99', dict(self.record, **clock), 'synthetic', at(700))
        return screen(self.pool, '11', self.ids, self.clocks, self.builds)

    def test_strict_first_start_for_both_clocks_and_both_maps(self):
        for key in ('parsedDateTime', 'statsDateTime'):
            self.clocks.clear()
            self.assertEqual(self.decide(**{key: 200})['status'], 'processing_gap')
        self.clocks.clear()
        self.pool['99']['completedAtUs'] = '200000000'
        self.assertEqual(self.decide()['status'], 'draft_gap')
        self.assertEqual(self.decide()['earlierMaps'], 0)

    def test_no_fetch_time_substitution_and_no_automatic_admission(self):
        self.assertEqual(self.decide()['status'], 'needs_metadata')
        self.assertEqual(self.decide(fetchedAt=None)['status'], 'needs_metadata')
        self.clocks.clear()
        self.pool['99']['players'].reverse()
        self.pool['102']['players'] = [dict(p, heroId=11-p['heroId']) for p in self.pool['102']['players']]
        self.assertEqual(self.decide(statsDateTime=199)['status'], 'ready_for_replay_review')
        self.builds = {'99': '1', '102': '2'}
        self.assertEqual(self.decide()['firstGap']['mapId'], '102')
        self.assertEqual(self.decide()['status'], 'build_or_processing_gap')

    def test_late_and_unchecked_sources_do_not_prove_a_gap(self):
        self.pool['98'] = synthetic_map('98', '8', 50, 100)
        result = self.decide(statsDateTime=210)
        self.assertEqual(result['status'], 'needs_metadata')
        self.assertEqual(result['firstGap']['unverified'], ['98'])
        self.assertEqual(result['firstGap']['late'], ['99'])
        add_clock(self.clocks, self.pool, '98', self.record, 'synthetic', at(700))
        self.assertEqual(self.decide()['status'], 'ready_for_replay_review')

    def test_bad_clock_conflict_and_unknown_fields_are_rejected(self):
        for row in [dict(parsedDateTime=99), dict(statsDateTime=None), dict(fetchedAt=at(101)),
                    dict(fetchedAt=at(701)), dict(leagueId='11'), dict(completedAtUs=100)]:
            with self.subTest(row=row), self.assertRaises(ValueError):
                self.decide(**row)
        self.decide(statsDateTime=205)
        with self.assertRaisesRegex(ValueError, 'Conflicting'):
            self.decide(statsDateTime=110)

    def test_bad_draft_and_partial_series_are_rejected(self):
        for bad in [dict(isPro=False), dict(players=self.pool['99']['players'][:9]),
                    dict(matchId='97'), dict(seriesId='11')]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                screen(dict(self.pool, **{'99': dict(self.pool['99'], **bad)}), '11', self.ids, {}, {})
        self.ids.reverse()
        with self.assertRaises(ValueError):
            self.decide()

    def test_seven_whole_series_keep_the_previous_calibration(self):
        report = read_pinned(EVIDENCE / 's3-04-h3-1win-clock-screen.json', REPORT_SHA)
        self.assertEqual(report['verifiedCommon'], dict(maps=46, wholeSeries=23))
        self.assertEqual(report['statusCounts'], dict(processing_gap=4, draft_gap=2, build_or_processing_gap=1))
        self.assertEqual(len(report['series']), 7)
        self.assertEqual(sum(len(v['mapIds']) for v in report['series'].values()), 17)
        self.assertEqual((len(report['requestedClockIds']), len(report['processing'])), (6, 30))
        self.assertEqual(sum(r['fetchedAt'] is None for r in report['processing'].values()), 12)
        self.assertEqual(report['processing']['8927063876']['statsDateTime'], 1785744108)
        self.assertEqual(len(report['buildOnly']), 3)
        self.assertFalse(any(report[k] for k in ('trainingPerformed', 'independentEvaluation', 'deployable',
                                                 'targetOutcomesIncluded', 'scoringPerformed', 'calibrationMapsAdded')))
        for field in ('winner', 'radiantWin', 'teamAWon', 'accountId', 'rawBody', 'bytesBase64', 'playerId'):
            self.assertNotIn(field, json.dumps(report))
