import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_wallachia8_6774 import conditional_supplements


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
