import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_blast6_6694 import verify_locator


class BlastLocatorTest(unittest.TestCase):
    def test_requires_matching_projection_and_replay_identity(self):
        slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
        players = [dict(slot=slot, heroId=i, kills=1) for i, slot in enumerate(slots, start=1)]
        match = dict(matchId='3', seriesId='4', isPro=True, startedAtUs=1000000,
                     completedAtUs=3000000, players=players)
        url = 'http://replay5.valve.net/570/3_6.dem.bz2'
        payload = dict(match_id=3, leagueid=19099, series_id=4, start_time=1, duration=2,
                       cluster=5, replay_salt=6, replay_url=url, players=[
                           dict(player_slot=p['slot'], hero_id=p['heroId'], kills=p['kills']) for p in players
                       ])
        self.assertEqual(verify_locator(match, payload), url)
        with self.assertRaisesRegex(ValueError, 'Locator identity differs'):
            verify_locator(match, payload, league='19435')
        self.assertEqual(verify_locator(match, dict(payload, leagueid=19435), league='19435'), url)
        with self.assertRaisesRegex(ValueError, 'Replay locator differs'):
            verify_locator(match, dict(payload, replay_url='http://replay5.valve.net/570/9_6.dem.bz2'))
        payload['players'][0]['kills'] = 2
        with self.assertRaisesRegex(ValueError, 'Locator player projection differs'):
            verify_locator(match, payload)
