import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import review_h3_ewc_transfer as intake


class TransferTests(unittest.TestCase):
    def test_revision_preserves_every_previous_row_and_groups_only_new_pairs(self):
        prior = json.loads(intake.PRIOR[0].read_bytes())
        report = json.loads((intake.EVIDENCE / 's3-04-h3-ewc-six-bo2-calibration-extension.json').read_bytes())
        ids = set(report['addedCalibrationMapIds'])
        self.assertEqual([r for r in report['rows'] if r['matchId'] not in ids], prior['rows'])
        self.assertEqual(len(ids), 12)
        self.assertEqual(len(intake.index(report['rows'])), 28)
        self.assertEqual(set(report['targetSeries']), intake.SERIES)
        self.assertFalse(report['deployable'] or report['trainingPerformed'] or report['targetOutcomesIncluded'])
        for sid, proof in report['targetSeries'].items():
            rows = [r for r in report['rows'] if json.loads(r['seriesKey']) == ['opendota', sid]]
            self.assertEqual([r['matchId'] for r in rows], proof['membership']['sourceMapIds'])
            self.assertEqual(len(rows), 2)
            cutoff = intake.micros(rows[0]['startedAt'])
            for row in rows:
                self.assertEqual(row['window'], 'calibration')
                self.assertEqual(int(row['featureHistoryCutoffAtUs']), cutoff)
                self.assertTrue(ids.isdisjoint(row['historyIds']))
                for mid in row['historyIds']:
                    clock = report['historicalClocks'][mid]
                    self.assertTrue(intake.processed_before(clock, cutoff))
                    self.assertFalse(intake.processed_before(clock, clock['statsDateTime'] * 10**6))

    def test_sibling_exclusion_covers_exported_and_json_keys(self):
        for key in ('opendota:42', '["opendota","42"]'):
            row = dict(matchId='9', isPro=True, seriesKey=key)
            intake.check_history([row], {'1'}, {'2'})
            for rows, ids, series in (([row], {'1'}, {'42'}), ([row], {'9'}, set()),
                                      ([row, row], set(), set()), ([dict(row, isPro=False)], set(), set())):
                with self.subTest(key=key), self.assertRaises(ValueError):
                    intake.check_history(rows, ids, series)

    def test_orientation_uses_native_slots_and_bound_team_ids(self):
        members = [dict(slot=s, accountId=str(s + 1), heroId=s + 1) for s in intake.SLOTS]
        target = dict(matchId='3', seriesId='4', members=members, providerTeamIds=['5', '7'])
        native = [dict(match_id='3', series_id='4', leagueid=19785, series_type=3, player_slot=s,
                       hero_id=s + 1, radiant_team_id='5', dire_team_id='7') for s in reversed(intake.SLOTS)]
        teams = {'5': 10, '7': 2}
        paired = dict(teamASide='dire')
        self.assertEqual(intake.check_sides(target, native, teams, paired)['teamAProviderId'], '7')
        with self.assertRaises(ValueError):
            intake.check_sides(target, native, teams, dict(teamASide='radiant'))
        native[0]['hero_id'] = 1
        with self.assertRaises(ValueError):
            intake.check_sides(target, native, teams, paired)

    def test_pc1_profile_units_and_direction(self):
        order = json.loads(intake.PRIOR[0].read_bytes())['featureOrder']['H3WithProfiles']
        base = dict(matchId='1', teamASide='dire', catalogueRevision='a')
        row = dict(**base, inputs=[1] * 6 + [0.7, -0.5] + [1] * 6, historyCoverage={}, historyIds=['2'])
        values = {k: 1 for k in order if k not in ('moveSpeedDeltaPer10', 'attackRangeDeltaPer100')}
        values.update(meanAttackRangeDelta=-50, meanMoveSpeedDelta=7)
        paired = dict(**base, h3=values, contextCoverage={}, contextDonorIds=['2'])
        intake.compare_inputs(row, paired, order)
        for key in values:
            with self.subTest(feature=key), self.assertRaises(ValueError):
                intake.compare_inputs(row, dict(paired, h3={**values, key: -values[key]}), order)
