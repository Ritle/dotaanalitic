import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from build_h3_development_tables import SLOTS
from review_h3_ti_clock_screen import (
    EVIDENCE, PARENT, REPORT_SHA, assess, build_options, memberships,
    possible_pairs, read_pinned, screen, series_key,
)


def game(mid, sid, start, heroes=range(1, 11)):
    return dict(matchId=mid, seriesId=sid, leagueId='10', isPro=True,
                startedAtUs=str(start * 10**6), completedAtUs=str((start+40) * 10**6),
                players=[dict(slot=k, heroId=h) for k, h in zip(SLOTS, heroes, strict=True)])


class TiClockScreenTests(unittest.TestCase):
    def setUp(self):
        self.ids = ['101', '102']
        self.maps = {'99': game('99', '9', 10), '101': game('101', '11', 200), '102': game('102', '11', 300)}
        self.clocks = {'99': dict(parsedDateTime=100, statsDateTime=150, fetchedAt='2026-12-17T00:00:00Z')}
        self.builds = dict.fromkeys(self.maps, '7')
        self.windows = [dict(build='7', startUs=1, endUs=200000000), dict(build='8', startUs=200000000)]

    def strict(self, best_of=3):
        return screen(self.maps, '11', self.ids, self.clocks, self.builds, best_of=best_of, require_build=True)

    def test_clock_only_matches_are_not_verified_builds(self):
        for k in ('99', '101', '102'):
            version = self.builds.pop(k)
            self.assertEqual(self.strict()['status'], 'needs_metadata')
            self.assertEqual(screen(self.maps, '11', self.ids, self.clocks, self.builds)['status'],
                             'ready_for_replay_review')
            self.builds[k] = version

    def test_change_in_second_map_needs_a_separate_earlier_source(self):
        self.builds['102'] = '8'
        self.assertEqual(self.strict()['firstGap']['mapId'], '102')
        self.maps['98'] = game('98', '8', 60)
        self.builds['98'] = '8'
        self.clocks['98'] = dict(self.clocks['99'], statsDateTime=200)
        gap = self.strict()['firstGap']
        self.assertEqual(gap['status'], 'build_or_processing_gap')
        self.assertEqual((gap['differentBuild'], gap['late']), (['99'], ['98']))
        self.clocks['98']['statsDateTime'] = 199
        self.assertEqual(self.strict()['status'], 'ready_for_replay_review')

    def test_bo5_includes_all_maps_and_one_cutoff(self):
        with self.assertRaises(ValueError):
            self.strict(5)
        for k in range(103, 106):
            mid = str(k)
            self.maps[mid] = game(mid, '11', 400+100*(k-103))
            self.builds[mid] = '7'
            self.ids.append(mid)
            self.assertEqual(self.strict(5)['cutoffAtUs'], '200000000')
        self.assertEqual(self.strict(5)['earlierMaps'], 1)
        self.builds['105'] = '8'
        self.assertEqual(self.strict(5)['firstGap']['mapId'], '105')
        with self.assertRaises(ValueError):
            self.strict()

    def test_hypotheses_do_not_override_headers_or_combine_pair_types_across_builds(self):
        self.assertEqual(build_options('101', self.maps, {}, self.windows, 0), {'8'})
        self.assertEqual(build_options('101', self.maps, self.builds, self.windows, 8), {'7'})
        self.maps['99'] = game('99', '9', 10, [1, 2, 11, 12, 13, 6, 14, 15, 16, 17])
        self.maps['98'] = game('98', '8', 60, [1, 12, 13, 14, 15, 6, 7, 16, 17, 18])
        versions = {'99': '7', '98': '8'}
        self.assertFalse(possible_pairs(self.maps, self.ids, versions, {}, self.windows, 8))
        versions['98'] = '7'
        self.assertTrue(possible_pairs(self.maps, self.ids, versions, {}, self.windows, 8))
        self.clocks['99']['statsDateTime'] = 200
        self.assertFalse(possible_pairs(self.maps, self.ids, versions, self.clocks, self.windows, 8))

    def test_protection_uses_the_whole_series_even_for_an_individual_map(self):
        for ms, keys in [({'101'}, set()), (set(), {'11'}), (set(), {'opendota:11'}), (set(), {series_key('11')})]:
            self.assertEqual(memberships({'old': (ms, keys)}, '11', self.ids), ['old'])
        self.assertEqual(memberships({'old': ({'99'}, {'9'})}, '11', self.ids), [])

    def test_prior_test_is_not_reused_as_a_new_source_and_partial_acceptance_fails(self):
        groups = {'11': dict(maps=self.ids, membership=dict(bestOf=3)),
                  '9': dict(maps=['98', '99'], membership=dict(bestOf=3))}
        self.maps['98'] = game('98', '9', 1)
        self.maps['99'] = game('99', '9', 50)
        args = groups, self.maps, self.builds, self.clocks, {'old': ({'98'}, set())}
        result = assess(*args, {'rows': []}, self.windows, [2])
        self.assertEqual(result['series']['9']['status'], 'previous_study')
        self.assertIn('11', result['archivedPairCoverage'])
        self.assertEqual(result['series']['11']['status'], 'draft_gap')
        self.assertEqual(result['replayReviewIds'], [])
        with self.assertRaisesRegex(ValueError, 'Incomplete previous admission'):
            assess(*args, {'rows': [dict(seriesKey=series_key('11'), matchId='101')]}, self.windows, [2])

    def test_frozen_pc1_pc2_archive_has_one_control_and_no_new_admissions(self):
        r = read_pinned(EVIDENCE / 's3-04-h3-ti-clock-screen.json', REPORT_SHA)
        rows = r['series']
        self.assertEqual(len(rows), 56)
        self.assertEqual(len({mid for row in rows.values() for mid in row['mapIds']}), 144)
        self.assertEqual(r['statusCounts'], dict(previous_study=29, already_calibrated=1, needs_metadata=16,
                                                 draft_gap=8, processing_gap=1, build_or_processing_gap=1))
        self.assertEqual((len(r['verifiedBuilds']), len(r['processing'])), (53, 32))
        self.assertEqual(r['archivedPairCoverage'], ['1130710'])
        self.assertEqual(rows['1130710']['status'], 'already_calibrated')
        self.assertEqual(rows['1133004']['bestOf'], 5)
        self.assertEqual(rows['1133004']['memberships'], ['reserved'])
        self.assertEqual(r['possibleMetadataLeadsByMarginHours'], {'2': [], '8': []})
        self.assertEqual(r['replayReviewIds'], [])
        control = rows['1130710']
        for mid, coverage in control['archiveSources'].items():
            for ids in coverage.values():
                self.assertTrue(ids)
                for k in ids:
                    self.assertNotIn(k, control['mapIds'])
                    self.assertEqual(r['verifiedBuilds'][mid], r['verifiedBuilds'][k])
                    for field in ('parsedDateTime', 'statsDateTime'):
                        self.assertLess(r['processing'][k][field] * 10**6, int(control['cutoffAtUs']))
        self.assertEqual(r['verifiedCommon'], read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', PARENT)['verifiedCommon'])
        self.assertFalse(any(r[k] for k in ('trainingPerformed', 'targetOutcomesIncluded', 'independentEvaluation',
                                            'scoringPerformed', 'calibrationMapsAdded', 'deployable')))
        for field in ('radiantWin', 'teamAWon', 'accountId', 'rawBody', 'bytesBase64', 'playerId'):
            self.assertNotIn(field, json.dumps(r))
