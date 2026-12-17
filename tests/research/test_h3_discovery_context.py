from hashlib import sha256
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import h3_discovery_context as context
import h3_discovery_profiles as profiles
from run_h3_discovery import summarize


class DiscoveryContextTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.rows, self.results = [], {}
        slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
        for mid, start in [('1', 100), ('2', 200), ('3', 300)]:
            players = [dict(heroId=i + 1, slot=slot, kills=i) for i, slot in enumerate(slots)]
            match = dict(matchId=mid, seriesId=mid, startedAtUs=start*10**6, completedAtUs=(start+40)*10**6,
                         players=players, isPro=True)
            self.rows.append(dict(series=mid, league='4', maps=[mid], start=start))
            self.results[mid] = dict(serverBuild='6969', match=match)
        self.times = {'1': 150, '2': 260}
        self.calls = []
        self.profile = dict(build='6969', resource=dict(sha256='a'*64), catalogue=dict(revision='a'*40),
                            heroes={str(i): dict(move_speed=300, attack_range=150, roles=['Carry'])
                                    for i in range(1, 11)})

    def capture(self, mid, *args, **kwargs):
        self.calls.append(mid)
        match = self.results[mid]['match']
        data = dict(id=int(mid), seriesId=int(mid), leagueId=4, startDateTime=match['startedAtUs']//10**6,
                    durationSeconds=40, parsedDateTime=145 if mid == '1' else 245,
                    statsDateTime=self.times[mid], gameVersionId=10,
                    players=[dict(heroId=p['heroId'], kills=p['kills'], playerSlot=p['slot'])
                             for p in match['players']])
        body = json.dumps(dict(data=dict(match=data)))
        return context.canonical(dict(url='https://api.stratz.com/graphql', fetchedAt='2026-01-01T00:00:00Z',
                                      body=body, status=200, sha256=sha256(body.encode()).hexdigest()))

    def run_tick(self, now=500):
        queue = dict(series=[dict(row) for row in self.rows])
        summarize(queue, self.results)
        with patch.object(context, 'fetch_clock', side_effect=self.capture), \
                patch.object(context, 'load_profile', return_value=self.profile):
            context.process_context(self.root, queue, self.results, 'synthetic', now)
        self.assertEqual(queue['admittedMaps'], 0)
        self.assertFalse(queue['trainingPerformed'])
        return queue

    def test_receipt_reused_and_no_requests_after_complete(self):
        self.assertEqual(self.run_tick()['contextCounts'], {'contextVerified': 1, 'profilePending': 1})
        self.assertEqual(self.run_tick()['contextCounts'], {'contextVerified': 2})
        self.assertTrue(self.run_tick()['clocksVerified'])
        self.assertEqual(self.calls, ['1'])

    def test_equal_stats_time_too_late_for_first_series_but_usable_for_later_one(self):
        self.times['1'] = 200
        self.assertEqual(self.run_tick()['contextCounts'], {'insufficientTimelyHistory': 1, 'contextVerified': 1})
        self.assertEqual(self.calls, ['1'])

    def test_missing_clock_retries_and_can_use_other_donor(self):
        self.times['1'] = None
        self.assertEqual(self.run_tick()['contextCounts'], {'pending': 2})
        self.assertEqual(self.run_tick()['contextCounts'], {'pending': 1, 'contextVerified': 1})
        self.assertEqual(self.calls, ['1', '2'])
        self.run_tick(1400)
        self.assertEqual(self.run_tick(3200)['contextCounts'], {'needsReview': 1, 'contextVerified': 1})

    def test_does_not_spend_quota_when_late_donor_was_required(self):
        # Only the first map covers a Radiant pair, only the second a Dire pair.
        for mid, keep in [('1', {1, 2, 6}), ('2', {6, 7, 1})]:
            for player in self.results[mid]['match']['players']:
                if player['heroId'] not in keep:
                    player['heroId'] += int(mid)*20
        self.times['1'] = 300
        self.assertEqual(self.run_tick()['contextCounts'], {'insufficientTimelyHistory': 1})
        self.run_tick()
        self.assertEqual(self.calls, ['1'])

    def test_missing_profile_cannot_pass(self):
        del self.profile['heroes']['1']
        self.run_tick()
        self.run_tick(1400)
        self.assertEqual(self.run_tick(3200)['series'][1]['contextStatus'], 'profileNeedsReview')

    def test_no_donor_if_series_no_longer_in_guard(self):
        self.run_tick()
        self.rows = self.rows[1:2]
        self.assertEqual(self.run_tick()['contextCounts'], {})
        self.assertEqual(self.calls, ['1'])

    def test_rejects_mismatched_stats(self):
        receipt = json.loads(self.capture('1'))
        self.results['1']['match']['players'][0]['kills'] += 1
        with self.assertRaises(ValueError):
            context.validate_clock(receipt, self.results['1']['match'], '4')

    def test_split_profile_checks_inclusion_crc_and_identity(self):
        name = 'npc_dota_hero_test'
        text = f'#base "heroes/{name}.txt"'
        data = b'"DOTAHeroes" { "npc_dota_hero_test" { "HeroID" "1" "AttackRange" "150" "MovementSpeed" "300" } }'
        package = f'scripts/npc/heroes/{name}.txt CRC:{zlib.crc32(data):x} size:{len(data)}'.encode()
        tags = {'1': {'name': name}}
        actual = profiles.split_values(text, package, tags, [1], lambda path: data)
        self.assertEqual(actual[1], dict(attack_range=150, move_speed=300))
        for manifest, body in [(text, data.replace(b'300', b'310')), ('', data)]:
            with self.assertRaises(ValueError):
                profiles.split_values(manifest, package, tags, [1], lambda path: body)

    def test_archive_limit_and_cached_entries(self):
        cache = context.ArchiveBudget(self.root)
        cache.requests['github'] = 6
        with self.assertRaises(context.BudgetReached):
            cache.receipt('unseen', 'github', None, None)
        (self.root / 'saved.json').write_bytes(b'{}')
        self.assertEqual(cache.receipt('saved', 'github', None, dict)[0], {})

    def test_archive_never_uses_later_version(self):
        row = dict(sha='a'*40, commit=dict(message='Client 6969', committer=dict(date='2026-10-27T21:15:00Z')))
        with patch.object(profiles, 'archive', return_value=json.dumps([row])):
            with self.assertRaises(ValueError):
                profiles.revision(None, profiles.CLIENT, 'dota/steam.inf', 100, '6969', {})
