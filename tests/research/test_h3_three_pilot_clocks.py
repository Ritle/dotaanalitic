import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_three_pilot_clocks import alternative_pool


def game(mid, series, start, end):
    return dict(matchId=mid, seriesId=series, isPro=True, startedAtUs=str(start), completedAtUs=str(end))


class PilotHistoryTest(unittest.TestCase):
    def setUp(self):
        self.targets = [game('10','series',100,110), game('11','series',140,150)]
        games = self.targets + [game('1','a',20,40), game('2','b',10,40), game('3','series',10,20),
                                game('4','c',20,100), game('5','d',20,30), game('6',None,10,20),
                                game('7','other',10,20), game('8','e',10,20)]
        self.maps = {m['matchId']:m for m in games}
        self.maps['8']['isPro'] = False
        self.metadata = [dict(matchId=k, leagueId='other' if k == '7' else 'event') for k in self.maps]

    def test_only_prior_pro_games_from_other_series_in_event(self):
        actual = alternative_pool(self.maps, list(reversed(self.metadata)), self.targets, ['5'])
        self.assertEqual([m['matchId'] for m in actual], ['1','2'])

    def test_duplicate_history_row_rejected(self):
        with self.assertRaisesRegex(ValueError,'Duplicate'):
            alternative_pool(self.maps,self.metadata+[dict(matchId='1',leagueId='event')],self.targets,[])
