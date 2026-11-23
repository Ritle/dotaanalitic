import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from freeze_h3_mid_economy import economy_input, freeze_row


class MidEconomyPlan(unittest.TestCase):
    def test_fixed_shrinkage_and_swap(self):
        for n, expected in [(1, .25), (3, .5), (9, .75)]:
            self.assertEqual(economy_input(1000, n), expected)
            self.assertEqual(economy_input(-1000, n), -expected)
        self.assertEqual(economy_input(0, 3), 0)
        self.assertEqual(economy_input(None, 0), 0)

    def test_inconsistent_observations_are_rejected(self):
        for mean, n in [(0, 0), (None, 1), (1, -1), (1, True), (float('nan'), 1)]:
            with self.subTest(mean=mean, n=n), self.assertRaises(ValueError):
                economy_input(mean, n)

    def test_keep_membership_and_use_distinct_counts(self):
        base = dict(matchId='1', window='train', teamASide='dire', seriesKey='s',
                    startedAt='t', inputs=[.1, .2, 999], inWholeSeriesComparison=False)
        h2 = dict(base, nominalWindow='train', inputs={'elo': .1, 'practice': .2})
        past = dict(goldN=0, xpN=1, bothN=0, priorMaps=1, meanGoldDeltaAB=None, meanXpDeltaAB=-400)
        evidence = dict(base, retrospective=past)
        def freeze(record):
            return freeze_row(base, h2, record, ['elo', 'practice'])
        row = freeze(evidence)
        self.assertEqual(row['inputs'], [.1, .2, 0, -.1])
        self.assertFalse(row['inWholeSeriesComparison'])
        self.assertEqual((row['goldN'], row['xpN']), (0, 1))
        with self.assertRaises(ValueError):
            freeze(dict(evidence, teamASide='radiant'))
        with self.assertRaises(ValueError):
            freeze(dict(evidence, retrospective=dict(past, bothN=1)))
