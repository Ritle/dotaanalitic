import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_kill_history import DAY_US, SLOTS, prior_coverage, project


class KillHistoryRevisionTests(unittest.TestCase):
    def setUp(self):
        slots = sorted(SLOTS)
        self.identities = {s: (str(s + 1), str(s + 1000)) for s in slots}
        self.verified = set(self.identities.values())
        self.frozen = dict(matchId='123', seriesId='12', isPro=True, startedAtUs='1000000',
                           completedAtUs='901000000', players=[dict(slot=s, heroId=s + 2) for s in slots])
        self.raw = dict(match_id=123, series_id=12, start_time=1, duration=900, players=[
            dict(player_slot=s, hero_id=s + 2, account_id=s + 1000, kills=0) for s in reversed(slots)])

    def test_verified_zero_partial_receipt_and_unverified_identity(self):
        players = self.raw['players']
        players[0].pop('kills')
        players[1]['kills'] = False
        players[2]['account_id'] = players[3]['account_id']
        self.verified.remove(self.identities[0])
        values = project(self.frozen, self.raw, self.identities, self.verified)['slots']
        self.assertEqual(values['132'], 'missing_counter')
        self.assertEqual(values['131'], 'invalid_counter')
        for slot in ('130', '129', '0'):
            self.assertEqual(values[slot], 'unverified_identity')
        self.assertEqual(values['128'], 0)

    def test_absent_source_conflicting_series_and_mismatching_hero(self):
        args = self.identities, self.verified
        self.assertEqual(project(self.frozen, None, *args)['status'], 'missing_receipt')
        self.assertEqual(project(self.frozen, dict(self.raw, series_id=11), *args)['status'], 'series_conflict')
        self.raw['players'][0]['hero_id'] = 999
        with self.assertRaisesRegex(ValueError, 'hero/slot'):
            project(self.frozen, self.raw, *args)

    def test_known_and_received_before_cutoff_and_whole_series_exclusion(self):
        cutoff = 100 * DAY_US
        start = cutoff - 90 * DAY_US
        past = start + DAY_US
        for earlier, end, fetched, known, previous, expected in [
            (start, past, past, past, '2', (True, True)),
            (start, past, past, None, '2', (True, False)),
            (start, past, cutoff, past, '2', (True, False)),
            (start, past, past, cutoff, '2', (True, False)),
            (start, cutoff, cutoff, cutoff, '2', (False, False)),
            (start - 1, past, past, past, '2', (False, False)),
            (start, past, past, past, '1', (False, False)),
            (start, past, past, past, None, (False, False)),
        ]:
            with self.subTest(previous=previous, known=known):
                self.assertEqual(prior_coverage([(earlier, end, fetched, known, previous)], cutoff, '1'), expected)
