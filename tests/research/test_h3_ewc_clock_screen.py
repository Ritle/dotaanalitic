import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from build_h3_development_tables import SLOTS
from review_h3_1win_clock_screen import screen
from review_h3_ewc_clock_screen import (
    ASSIGNED, EVIDENCE, LEAGUE, REPORT_SHA, assess, digest, drafts, partition, read_pinned, reconcile, series_key,
)


def game(mid, sid, start):
    return dict(matchId=mid, seriesId=sid, leagueId='10', isPro=True,
                startedAtUs=str(start * 10**6), completedAtUs=str((start + 40) * 10**6),
                players=[dict(slot=k, heroId=h) for h, k in enumerate(SLOTS, start=1)])


class EwcScreenTest(unittest.TestCase):
    def test_bo2_requires_two_maps_and_source_before_first(self):
        maps = {'99': game('99', '9', 10), '101': game('101', '11', 200), '102': game('102', '11', 300)}
        builds = dict.fromkeys(maps, '7')
        clocks = {'99': dict(parsedDateTime=100, statsDateTime=199, fetchedAt='2026-12-17T00:00:00Z')}

        def review():
            return screen(maps, '11', list(maps)[1:], clocks, builds, best_of=2, require_build=True)
        self.assertEqual(review()['status'], 'ready_for_replay_review')
        clocks['99']['statsDateTime'] = 200
        self.assertEqual(review()['status'], 'processing_gap')
        clocks['99']['statsDateTime'] = 199
        builds['102'] = '8'
        self.assertEqual(review()['firstGap']['mapId'], '102')
        maps.pop('102')
        with self.assertRaises(ValueError):
            review()

    def test_protects_whole_series_and_distinguishes_ownership(self):
        groups = {sid: dict(maps=[sid + '1', sid + '2']) for sid in ('11', '12', '13', ASSIGNED, '14')}
        known = dict(openDotaSeriesIds=list(groups), mapIds=[k for v in groups.values() for k in v['maps']])
        known['mapIds'].remove('122')
        splits = dict(test=({'111'}, set()))
        parent = dict(rows=[dict(seriesKey=series_key('13'), matchId=k) for k in groups['13']['maps']])
        self.assertEqual(partition(groups, known, splits, parent, {'14'}),
                         {'11': 'previous_study', '12': 'unconfirmed_exposure', '13': 'already_calibrated',
                          '14': 'outside_mode', ASSIGNED: 'peer_owned'})
        parent['rows'].pop()
        with self.assertRaisesRegex(ValueError, 'prior calibration'):
            partition(groups, known, splits, parent, {'14'})

    def test_cross_check_uses_slots_and_does_not_replace_changed_heroes(self):
        maps = {'101': game('101', '11', 200), '102': game('102', '11', 300)}
        groups = {'11': dict(maps=list(maps), start=200)}
        maps['101']['players'].reverse()
        row = dict(match_id='101', series_id='11', leagueid=LEAGUE, lobby_type=1,
                   tier='premium', start_time=200, duration=40, slots=SLOTS, heroes=list(range(1, 11)), total=1)

        def review():
            raw = json.dumps(dict(rows=[row], rowCount=1))
            return drafts(groups, {}, maps, dict(body=raw, sha256=digest(raw.encode())), dict(match_id=0))
        pool, counts = review()
        self.assertEqual(counts, {'frozen': 2, 'overlap': 1})
        self.assertEqual(pool['101']['players'][0]['slot'], 0)
        self.assertEqual(maps['101']['players'][0]['slot'], 132)
        row['heroes'].reverse()
        with self.assertRaisesRegex(ValueError, 'Different historical'):
            review()
        row['heroes'].reverse()
        row['total'] = 2
        with self.assertRaisesRegex(ValueError, 'weekly page'):
            review()

    def test_optimistic_window_does_not_authorize_replay_collection(self):
        pool = {'99': game('99', '9', 10), '101': game('101', '11', 200), '102': game('102', '11', 300)}
        groups = {'11': dict(maps=['101', '102'], start=200, bestOf=2, origin='frozen')}
        builds = dict.fromkeys(pool, '7')
        clocks = {'99': dict(parsedDateTime=100, statsDateTime=120, fetchedAt=None)}

        def review():
            return assess(groups, {}, pool, builds, clocks, [dict(build='7', startUs=1)], [2, 8])
        self.assertEqual(review()['replayReviewIds'], [])
        self.assertEqual(review()['possibleWithClockEvidenceOnly'], ['11'])
        builds.pop('99')
        result = review()
        self.assertEqual(result['possibleMetadataLeadsByMarginHours']['8'], ['11'])
        self.assertEqual(result['possibleWithClockEvidenceOnly'], [])
        self.assertEqual(result['replayReviewIds'], [])
        builds['99'] = '7'
        clocks['99']['fetchedAt'] = '2026-12-17T00:00:00Z'
        self.assertEqual(review()['replayReviewIds'], ['11'])

    def test_pinned_ewc_screen_and_disjoint_lists(self):
        report = read_pinned(EVIDENCE / 's3-04-h3-ewc-clock-screen.json', REPORT_SHA)
        rows = report['series']
        self.assertEqual(len(rows), 71)
        self.assertEqual(len({k for row in rows.values() for k in row['mapIds']}), 149)
        self.assertEqual(report['originCounts'], dict(frozen=45, additional=14, separate=12))
        self.assertEqual(report['statusCounts'], dict(already_calibrated=20, unconfirmed_exposure=6,
                         peer_owned=1, previous_study=1, outside_mode=1, draft_gap=7,
                         processing_gap=2, build_or_processing_gap=10, needs_metadata=23))
        self.assertEqual(report['draftSources'], dict(frozen=104, overlap=62, weeklyOnly=24, opener=1))
        self.assertEqual((len(report['verifiedBuilds']), len(report['processing'])), (95, 35))
        self.assertIsNone(report['processing']['8890008812']['fetchedAt'])
        self.assertEqual(rows[ASSIGNED]['status'], 'peer_owned')
        self.assertEqual(rows['1119248']['status'], 'outside_mode')
        self.assertEqual(rows['1122069']['status'], 'previous_study')
        excluded = set()
        for row in rows.values():
            if row['status'] in ('previous_study', 'unconfirmed_exposure', 'peer_owned', 'outside_mode'):
                excluded.update(row['mapIds'])
        for key in ('processing', 'verifiedBuilds'):
            self.assertTrue(excluded.isdisjoint(report[key]))
        self.assertEqual(report['possibleMetadataLeadsByMarginHours'], {'2': [], '8': []})
        self.assertEqual(report['possibleWithClockEvidenceOnly'], [])
        self.assertEqual(report['verifiedCommon'], dict(maps=46, wholeSeries=23))
        self.assertEqual(report['remainingMaps'], 4)
        self.assertFalse(any(report[k] for k in ('trainingPerformed', 'targetOutcomesIncluded', 'independentEvaluation',
                                                 'scoringPerformed', 'calibrationMapsAdded', 'deployable', 'replayReviewIds')))
        for field in ('radiantWin', 'teamAWon', 'accountId', 'rawBody', 'playerId', 'bytesBase64'):
            self.assertNotIn(field, json.dumps(report))

    def test_reconciles_every_valve_series_and_rejects_repeated_peer_ids(self):
        report = read_pinned(EVIDENCE / 's3-04-h3-ewc-clock-screen.json', REPORT_SHA)
        series = report['series']
        outside, incomplete = report['outsidePeerArchive'], report['incompleteBracketRows']
        self.assertEqual(len(series.keys() | outside.keys() | incomplete.keys()), 78)
        self.assertEqual(len(outside), 4)
        self.assertEqual(len(incomplete), 3)
        repeated = dict(seriesId='11', targetMapIds=['101', '102'])
        peer = {'build-sensitivity': dict(series=[repeated]), '12-series-exposure': dict(series=[]),
                'additional': dict(withoutVerifiedFullSeries=[], featureReadyCandidates=[],
                                   otherBuildDeferred=repeated)}
        with patch('review_h3_ewc_clock_screen.candidates', return_value={'11': dict(maps=['101', '102'])}), \
                patch('review_h3_ewc_clock_screen.source_membership', return_value=dict(
                    status='complete_map_list', sourceMapIds=['101', '102'], bestOf=2)):
            with self.assertRaisesRegex(ValueError, 'repeated'):
                reconcile(dict(info=dict(league_id=19785), series_infos=[{}]), {}, peer, 2)
