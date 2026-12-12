import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_wallachia8_6774 import conditional_supplements, covering_pairs


def match(mid, series, start, hero_offset=0):
    slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
    return dict(matchId=mid, seriesId=series, startedAtUs=start, completedAtUs=start + 1,
                receiptSha256='a' * 64, players=[
                    dict(slot=slot, heroId=hero, kills=1)
                    for hero, slot in enumerate(slots, start=hero_offset + 1)
                ])


class Wallachia6774HistoryTest(unittest.TestCase):
    def test_selects_only_history_filling_the_gap(self):
        target = match('3', '30', 100)
        irrelevant = match('1', '10', 10, hero_offset=10)
        matching = match('2', '20', 20)
        self.assertEqual(conditional_supplements(target, [], [irrelevant, matching]),
                         [dict(matchId='2', payloadSha256='a' * 64)])
        self.assertEqual(conditional_supplements(target, [matching], [irrelevant]), [])

    def test_pair_requires_both_partial_drafts(self):
        target = match('4', '40', 100)
        first = match('1', '10', 10, hero_offset=10)
        second = match('2', '20', 20, hero_offset=20)
        unrelated = match('3', '30', 30, hero_offset=30)
        for index in (0, 1, 5):
            first['players'][index]['heroId'] = target['players'][index]['heroId']
        for index in (6, 7):
            second['players'][index]['heroId'] = target['players'][index]['heroId']
        candidates = [first, second, unrelated]
        self.assertEqual(conditional_supplements(target, [], candidates), [])
        self.assertEqual(covering_pairs(target, [], candidates),
                         [[dict(matchId=mid, payloadSha256='a' * 64) for mid in ('1', '2')]])
