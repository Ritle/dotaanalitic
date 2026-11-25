import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_birmingham_6726 import event_history


class EveningHistoryTest(unittest.TestCase):
    def test_optimistic_pool_is_event_and_interval_specific_and_respects_observed_build(self):
        starts = {'a':10, 'b':15, 'c':20, 'd':9, 'e':10, 'f':15}
        maps = {i:dict(matchId=i, startedAtUs=str(t)) for i,t in starts.items()}
        meta = {i:dict(leagueId='other' if i == 'e' else 'event') for i in starts}
        builds = {'a':'6726', 'f':'6725'}
        pool = event_history(maps, meta, 'event', builds, '6726', [10,20])
        self.assertEqual([m['matchId'] for m in pool], ['a','b'])
