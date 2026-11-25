import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_dreamleague_6790 import DAY_US, as_of_target, match_day_candidates


def game(mid, start, end, heroes):
    slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
    return dict(matchId=mid, seriesId=mid, startedAtUs=str(start), completedAtUs=str(end),
                players=[dict(slot=s, heroId=h, kills=0) for s,h in zip(slots, heroes)])


class DreamLeagueClockTest(unittest.TestCase):
    def setUp(self):
        self.target = game('1', DAY_US+100_000_000, DAY_US+110_000_000, range(1, 11))
        self.radiant = game('2', DAY_US, DAY_US+2_000_000, [1,2,20,21,22,6,23,24,25,26])
        self.dire = game('3', DAY_US, DAY_US+3_000_000, [6,7,20,21,22,23,24,25,26,27])

    def test_union_of_timely_same_build_games(self):
        clocks = {mid: dict(parsedDateTime=86490, statsDateTime=86499) for mid in ['2','3']}
        builds = dict.fromkeys(['1','2','3'], '6790')
        def result():
            return as_of_target(self.target, [self.radiant,self.dire], clocks, builds)['afterClockFilter']
        self.assertTrue(result()['covered'])
        clocks['3']['statsDateTime'] = 86500
        self.assertEqual(result()['pairs']['direAlly'], 0)
        clocks['3']['statsDateTime'] = 86499
        for build in ('6789', None):
            builds['3'] = build
            self.assertFalse(result()['covered'])

    def test_utc_day_and_allied_pair_required(self):
        previous = dict(self.radiant, startedAtUs=str(DAY_US-10), completedAtUs=str(DAY_US-1))
        opponents_only = game('4', DAY_US, DAY_US+1, [1,20,21,22,23,6,24,25,26,27])
        self.assertEqual(match_day_candidates([previous, self.dire, opponents_only], self.target), [self.dire])
