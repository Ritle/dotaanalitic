import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_pari_cross_event import REPORT, audit, disposition, screen_series


class CrossEventScreenTests(unittest.TestCase):
    def setUp(self):
        self.target = dict(series='2', build='6969', start='20000000', heroes=list(range(1, 11)))
        self.donor = dict(series='1', build='6969', start='1000000', end='9000000',
                          heroes=list(range(10, 0, -1)))
        self.clock = dict(parsedDateTime=15, statsDateTime=19, gameVersionId=190)

    def check(self, donor):
        return screen_series({'1': donor, '2': self.target}, '2', ['2'])

    def test_strict_clocks_and_flipped_sides(self):
        timely = self.check(dict(self.donor, clock=self.clock))
        self.assertEqual(timely['missingAllyPairs'], [])
        for field in ('parsedDateTime', 'statsDateTime'):
            late = self.check(dict(self.donor, clock=dict(self.clock, **{field: 20})))
            self.assertTrue(late['blockedByAllyCoverage'])
            self.assertEqual(late['missingAllyPairs'][0]['late'][0]['delaySeconds'], 0)
        unchecked = self.check(self.donor)
        self.assertFalse(unchecked['blockedByAllyCoverage'])
        self.assertEqual(len(unchecked['missingAllyPairs']), 2)
        self.assertEqual(unchecked['history']['timely'], [])

    def test_unchecked_nonmatching_side_cannot_fill_the_gap(self):
        donor = dict(self.donor, heroes=[1, 2, 6, 11, 12, 7, 13, 14, 15, 16])
        screen = self.check(donor)
        self.assertTrue(screen['blockedByAllyCoverage'])
        self.assertEqual([g['side'] for g in screen['missingAllyPairs'] if g['blockedEvenIfUncheckedTimely']], ['dire'])
        for change in (dict(series='2'), dict(build='6968'), dict(end='20000000')):
            self.assertEqual(self.check(dict(self.donor, **change))['history']['unchecked'], [])
        with self.assertRaises(ValueError):
            self.check(dict(self.donor, heroes=[1] * 10))

    def test_external_source_does_not_imply_admission(self):
        row = dict(league='44', series='1', teams=2, tier='professional', lobby=1, start=10, end=15)
        self.assertEqual(disposition(row, 16000000), 'needsMembershipAndReplayCheck')
        self.assertEqual(disposition(row, 15000000), 'notCompletedBeforeSeries')
        for change in (dict(series='0'), dict(teams=1)):
            self.assertEqual(disposition(dict(row, **change), 16000000), 'missingSeriesOrTeams')
        for change in (dict(tier='excluded'), dict(lobby=0)):
            self.assertEqual(disposition(dict(row, **change), 16000000), 'notVerifiedPro')

    def test_frozen_inputs_and_both_hard_gaps(self):
        report = json.loads((Path(__file__).resolve().parents[2] / REPORT).read_bytes())
        self.assertEqual(audit(report['inputs']), report)
        for sid, mid, seconds in [('1161145','9066349307',70587), ('1161402','9067177642',2184)]:
            s = report['series'][sid]
            self.assertFalse(s['possibleExternal'])
            self.assertEqual(s['history']['timely'], ['9065511384'])
            gap, = [g for g in s['missingAllyPairs'] if g['blockedEvenIfUncheckedTimely']]
            self.assertEqual((gap['matchId'], gap['side']), (mid,'dire'))
            self.assertEqual(min(m['delaySeconds'] for m in gap['late']), seconds)
        report['inputs']['outside']['9065559054']['series'] = '55'
        with self.assertRaises(ValueError):
            audit(report['inputs'])
