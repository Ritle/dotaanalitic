import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_dreamleague_6791 import SLOTS
from review_h3_wallachia8_headers import history_audit


class WallachiaHeaderHistoryTest(unittest.TestCase):
    def test_unknown_build_can_only_enter_optimistic_bound(self):
        players = [dict(slot=slot, heroId=hero, kills=1) for hero, slot in enumerate(SLOTS, start=1)]

        def match(mid, series, start, end):
            return dict(matchId=mid, seriesId=series, startedAtUs=str(start * 10**6),
                        completedAtUs=str(end * 10**6), isPro=True, players=players)

        target = match('4', '4', 100, 110)
        unknown = match('1', '1', 30, 40)
        late = match('2', '2', 70, 80)
        sibling = match('3', '4', 85, 95)
        builds = {mid: '6774' for mid in '234'}
        clocks = {'2': dict(parsedDateTime=99, statsDateTime=100),
                  '3': dict(parsedDateTime=98, statsDateTime=99)}
        result = history_audit(target, [unknown, late, sibling], builds, clocks)
        self.assertEqual(result['timely']['historyIds'], [])
        self.assertEqual(result['knownBuildUpperBound']['historyIds'], [])
        self.assertEqual(result['sameEventUpperBound']['historyIds'], ['1'])
