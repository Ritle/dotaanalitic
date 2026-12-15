import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from plan_h3_after_1088795 import (
    BUILD, DONOR, DONOR_SERIES, DONOR_SERIES_MAPS, SERIES_KEY, TARGETS,
    accepted_sources, canonical, digest, verify_boundaries,
)


class WallachiaRevisionTest(unittest.TestCase):
    def setUp(self):
        self.series = {'["opendota","1"]': ['1'], SERIES_KEY: list(TARGETS)}
        validation_key = '["opendota","2"]'
        self.dataset = {'syntheticOnly': False, 'independentTest': False, 'rows': [
            self.row(mid, key) for key, members in self.series.items() for mid in members
        ] + [self.row('2', validation_key, 'validation')]}
        self.parent = {'featureSourceOnly': ['3'], 'excludedLateSource': ['4'], 'independentBoundaries': {
            'protectedDevelopmentMembershipSha256': digest(canonical({'2': ['validation', validation_key]})),
            'protectedDevelopmentMapCount': 1,
            'checkedIndependentWindows': {'planned': {'fromInclusive': '2027-01-08T00:00:00Z'}},
        }}

    @staticmethod
    def row(mid, key, window='train'):
        return dict(matchId=mid, seriesKey=key, nominalWindow=window, pairedEligible=True,
                    startedAt='2026-04-20T15:36:03Z')

    def test_requires_full_wallachia_series_and_excludes_history_sources(self):
        self.assertEqual(verify_boundaries(self.dataset, self.parent, self.series)['protectedDevelopmentMapCount'], 1)
        self.series[SERIES_KEY].pop()
        with self.assertRaisesRegex(ValueError, 'entire known series'):
            verify_boundaries(self.dataset, self.parent, self.series)
        self.series[SERIES_KEY].extend([TARGETS[-1], DONOR])
        with self.assertRaisesRegex(ValueError, 'history-only source'):
            verify_boundaries(self.dataset, self.parent, self.series)

    def test_rejects_modified_held_out_membership_and_registration_overlap(self):
        self.dataset['rows'][-1]['seriesKey'] = '["opendota","30"]'
        with self.assertRaisesRegex(ValueError, 'Development folds'):
            verify_boundaries(self.dataset, self.parent, self.series)
        self.dataset['rows'][-1]['seriesKey'] = '["opendota","2"]'
        window = self.parent['independentBoundaries']['checkedIndependentWindows']['planned']
        window['fromInclusive'] = '2026-04-20T15:36:03Z'
        with self.assertRaisesRegex(ValueError, 'crosses an independent'):
            verify_boundaries(self.dataset, self.parent, self.series)

    def test_scoped_revision_excludes_both_maps_from_the_external_series(self):
        target = '["opendota","1072323"]'
        sources = ('8718859309', '8718909166')
        self.series[target] = self.series.pop(SERIES_KEY)
        for row in self.dataset['rows']:
            if row['seriesKey'] == SERIES_KEY:
                row['seriesKey'] = target
        self.assertEqual(verify_boundaries(
            self.dataset, self.parent, self.series, target_series=target, source_ids=sources,
        )['protectedDevelopmentMapCount'], 1)
        for source in sources:
            with self.subTest(source=source):
                series = {**self.series, target: [*self.series[target], source]}
                with self.assertRaisesRegex(ValueError, 'history-only source'):
                    verify_boundaries(self.dataset, self.parent, series, target_series=target, source_ids=sources)

    def test_donor_clocks_must_both_precede_series(self):
        proof = {'source': {
            'matchId': DONOR, 'use': 'history_features', 'build': BUILD,
            'membership': {'valveSeriesId': DONOR_SERIES, 'status': 'complete_map_list',
                           'sourceMapIds': sorted(DONOR_SERIES_MAPS)},
            'parsedAt': '1970-01-01T00:00:00Z', 'statsAt': '1970-01-01T00:00:01Z',
        }}
        builds, clocks = {}, {}
        with self.assertRaisesRegex(ValueError, 'at or after'):
            accepted_sources(proof, builds, clocks, 10**6)
        self.assertFalse(builds or clocks)
        accepted_sources(proof, builds, clocks, 2 * 10**6)
        self.assertEqual(builds, {DONOR: BUILD})
        self.assertEqual(clocks, {DONOR: {'parsedDateTime': 0, 'statsDateTime': 1}})
