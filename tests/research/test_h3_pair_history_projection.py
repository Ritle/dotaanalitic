"""Synthetic fixtures exercising the pinned history replay under Python 3.14."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from project_h3_pair_history import project, replay


class HistoryProjection(unittest.TestCase):
    def setUp(self):
        start = '2026-03-01T10:00:00.000Z'
        self.cutoff = replay.micros(start)
        self.row = dict(matchId='3', teamASide='dire', seriesKey='["opendota","2"]', window='train',
                        startedAt=start, featureHistoryCutoffAtUs=str(self.cutoff), historyIds=['1'],
                        serverBuild='6772', inputs=[0] * 6, historyCoverage={})
        self.games = {
            '3': dict(seriesId='2', isPro=True, startedAtUs=self.cutoff,
                      players=[dict(slot=slot, heroId=10-i) for i, slot in enumerate(replay.SLOTS)][::-1]),
            '1': dict(seriesId='1', isPro=True, startedAtUs=self.cutoff - 90*replay.DAY_US,
                      completedAtUs=self.cutoff-2),
        }

    def test_selects_target_heroes_by_actual_slots_without_target_result(self):
        projected = project(self.row, self.games, {}, {})
        self.assertEqual(projected['teams'], [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10]])
        flipped = project(dict(self.row, teamASide='radiant'), self.games, {}, {})
        self.assertEqual(flipped['teams'], projected['teams'][::-1])
        self.assertNotIn('radiantWin', projected)

    def test_excludes_same_series_late_old_and_unknown_professional_maps(self):
        for change in (dict(seriesId='2'), dict(completedAtUs=self.cutoff), dict(isPro=None),
                       dict(startedAtUs=self.games['1']['startedAtUs']-1)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                project(self.row, {**self.games, '1': dict(self.games['1'], **change)}, {}, {})

    def test_scoped_receipt_requires_build_target_series_and_processing_before_cutoff(self):
        key = self.row['seriesKey']
        for build, series, time in [('6771', key, self.cutoff-1), ('6772', 'other', self.cutoff-1),
                                    ('6772', key, self.cutoff)]:
            with self.assertRaisesRegex(ValueError, 'scope'):
                project(self.row, self.games, {'1': build}, {'1': ({series}, time)})
        project(self.row, self.games, {'1': '6772'}, {'1': ({key}, self.cutoff-1)})

    def test_rejects_duplicate_history_target_leakage_and_other_windows(self):
        for change in (dict(historyIds=['1', '1']), dict(historyIds=['3']), dict(window='calibration'),
                       dict(window='development_test'), dict(window='independent'), dict(teamASide=None)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                project(dict(self.row, **change), self.games, {}, {})
