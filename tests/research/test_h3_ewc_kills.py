import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_kills import SLOTS, sha, source_map, summarize


class EwcKillTests(unittest.TestCase):
    def setUp(self):
        self.target = dict(matchId='3', seriesId='20', startedAtUs='3000000000',
                           players=[dict(slot=s, heroId=i) for i, s in enumerate(sorted(SLOTS), 1)])
        self.names = {i: str(i) for i in range(1, 11)}
        self.prior = dict(matchId='1', seriesId='10', startedAtUs='1000000', completedAtUs='601000000',
                          durationSeconds=600, source=dict(knownAt=None, fetchedAt='1970-01-01T00:20:00Z'),
                          players=[dict(heroId=1, kills=0), dict(heroId=2, kills=None), dict(heroId=6, kills=3)])

    def test_rate_pools_seconds_and_preserves_known_zero_and_missing(self):
        second = dict(self.prior, matchId='2', durationSeconds=1200, completedAtUs='1201000000',
                      players=[dict(heroId=6, kills=3)])
        result = summarize([self.prior, second], self.target, self.names, False)
        self.assertEqual(result['dire']['meanKillsPer10'], 2)
        self.assertEqual(result['radiant']['covered'], 1)
        self.assertEqual(result['radiant']['heroes'][0]['killsPer10'], 0)
        self.assertIsNone(result['radiant']['heroes'][1]['killsPer10'])

    def test_receipt_requires_both_clocks_strictly_before_target(self):
        for known, fetched, expected in [(None, 20, 0), (50, 20, 0), (20, 50, 0), (20, 21, 1)]:
            src = dict(knownAt=None if known is None else f'1970-01-01T00:{known}:00Z',
                       fetchedAt=f'1970-01-01T00:{fetched}:00Z')
            result = summarize([dict(self.prior, source=src)], self.target, self.names, True)
            self.assertEqual(result['radiant']['covered'], expected)

    def test_same_series_duplicate_source_and_equal_completion_are_rejected(self):
        for rows in [[dict(self.prior, seriesId='20')], [self.prior, self.prior],
                     [dict(self.prior, completedAtUs=self.target['startedAtUs'])]]:
            with self.assertRaises(ValueError):
                summarize(rows, self.target, self.names, False)

    def test_shuffled_receipt_joins_by_native_slot_and_rejects_identity_mismatch(self):
        ids = [dict(slot=slot, heroId=i, playerId=str(i), accountId=str(i + 500))
               for i, slot in enumerate(sorted(SLOTS), 1)]
        players = [dict(player_slot=p['slot'], hero_id=p['heroId'], account_id=int(p['accountId']),
                        kills=0 if p['slot'] == 0 else None) for p in reversed(ids)]
        body = json.dumps(dict(match_id=1, series_id=10, leagueid=7, start_time=1, duration=600, players=players))
        digest = sha(body.encode())
        src = dict(provider='opendota', endpoint='/matches/1', fetchedAt='1970-01-01T00:20:00Z',
                   knownAt=None, payloadSha256=digest)
        frozen = dict(self.prior, isPro=True, players=self.target['players'], receiptSha256=digest,
                      fetchedAtUs='1200000000', knownAtUs=None)
        entry = dict(observation=dict(rawBody=body, source=src), identities=ids)
        parsed = source_map('1', entry, frozen, '7')['players']
        self.assertEqual(parsed[0]['kills'], 0)
        self.assertIsNone(parsed[-1]['kills'])
        ids[0]['accountId'] = '9999'
        with self.assertRaisesRegex(ValueError, 'Account, hero or slot'):
            source_map('1', entry, frozen, '7')
