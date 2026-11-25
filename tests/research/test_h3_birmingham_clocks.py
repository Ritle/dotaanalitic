import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_birmingham_clocks import review_target


def game(mid, series, start, end):
    slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
    return dict(matchId=mid, seriesId=series, isPro=True, startedAtUs=str(start * 10**6),
                completedAtUs=str(end * 10**6), players=[dict(slot=s, heroId=i+1, kills=0) for i,s in enumerate(slots)])


class BirminghamClockTest(unittest.TestCase):
    def test_unmeasured_clock_only_counts_towards_upper_bound(self):
        target = game('1','target',100,200)
        source = game('2','previous',1,10)
        maps = [source, game('3','previous',11,20), game('4','target',1,5), game('5','other',90,100)]
        clocks = {'2': dict(parsedDateTime=90, statsDateTime=100)}
        row = review_target(target, '2', maps, clocks)
        self.assertEqual(row['originalLeadUs'], 0)
        self.assertFalse(row['pooled']['covered'])
        self.assertEqual(row['upperBound']['historyIds'], ['3'])
        clocks['3'] = dict(parsedDateTime=None, statsDateTime=101)
        self.assertFalse(review_target(target, '2', maps, clocks)['upperBound']['covered'])

    def test_source_too_late_for_one_target_can_cover_a_later_series(self):
        original, alternative = game('2','old',1,10), game('3','earlier',2,11)
        clocks = {'2': dict(parsedDateTime=300, statsDateTime=301), '3': dict(parsedDateTime=120, statsDateTime=125)}
        for cutoff, expected in [(100,False), (126,True)]:
            row = review_target(game('1','target',cutoff,cutoff+30), '2', [original,alternative], clocks)
            self.assertFalse(row['original']['covered'])
            self.assertEqual(row['pooled']['covered'], expected)
