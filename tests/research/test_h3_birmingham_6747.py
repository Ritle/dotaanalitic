import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_birmingham_6747 import BUILD, inspect_target
from review_h3_dreamleague_6791 import SLOTS


class BirminghamProfileHistoryTest(unittest.TestCase):
    def test_archive_date_is_a_search_hint_and_sibling_maps_are_excluded(self):
        players = [dict(slot=slot, heroId=hero, kills=1) for hero, slot in enumerate(SLOTS, start=1)]

        def match(mid, series, start, end):
            return dict(matchId=mid, seriesId=series, startedAtUs=str(start * 10**6),
                        completedAtUs=str(end * 10**6), isPro=True, players=players)

        target = match('4', '4', 100, 110)
        early = match('1', '1', 30, 40)
        candidate = match('2', '2', 70, 80)
        sibling = match('3', '4', 85, 95)
        meta = {mid: dict(leagueId='9') for mid in '1234'}
        builds = {mid: BUILD for mid in '134'}
        clocks = {mid: dict(parsedDateTime=98, statsDateTime=99) for mid in '13'}
        profiles = {hero: dict(move_speed=300, attack_range=150) for hero in range(1, 11)}
        result = inspect_target(target, [early, candidate, sibling], meta, builds, clocks,
                                profiles, 60 * 10**6, build=BUILD)
        self.assertEqual(result['confirmedHistoryIds'], ['1'])
        self.assertEqual(result['timelyHistory']['historyIds'], ['1'])
        self.assertEqual(result['potentialHistoryAfterArchiveCommitIds'], ['2'])
