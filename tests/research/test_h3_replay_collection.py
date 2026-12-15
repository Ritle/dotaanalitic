import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import collect_h3_replay_batch as collector
import review_h3_dreamleague28_6709 as client_6709
from plan_h3_training_follow_up import minimum_request_plan, rank
from review_h3_birmingham_build import archived_replay_url, sha


def match(mid, series, start):
    return dict(matchId=mid, seriesId=series, isPro=True, startedAtUs=start * 10**6,
                completedAtUs=(start + 1) * 10**6,
                players=[dict(slot=slot, heroId=hero, kills=0)
                         for hero, slot in enumerate([0, 1, 2, 3, 4, 128, 129, 130, 131, 132], start=1)])


class CollectionTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.cache = Path(directory.name)

    def test_retry_resumes_from_validated_cache(self):
        fetch = Mock(side_effect=[collector.TemporaryFailure('transport'), b'{"value":1}'])
        check = Mock(side_effect=lambda row: row['value'])
        with patch.object(collector.time, 'sleep') as sleep:
            collection = collector.Collection(self.cache)
            saved = collection.receipt('opendota-1', 'opendota', fetch, check)
        self.assertEqual(fetch.call_count, 2)
        sleep.assert_called_once_with(1)
        resumed = collector.Collection(self.cache, offline=True)
        self.assertEqual(resumed.receipt('opendota-1', 'opendota', fetch, check), saved)
        self.assertEqual(resumed.requests, {})
        self.assertEqual(fetch.call_count, 2)

    def test_provider_retry_after_persists_across_attempts(self):
        limited = Mock(side_effect=collector.TemporaryFailure('HTTP 429', '60'))
        with patch.object(collector.time, 'time', return_value=1000):
            with self.assertRaisesRegex(ValueError, 'HTTP 429'):
                collector.Collection(self.cache).receipt('opendota-1', 'opendota', limited, lambda row: row)
        self.assertFalse((self.cache / 'opendota-1.json').exists())
        second = Mock(return_value=b'{"value":2}')
        with patch.object(collector.time, 'time', return_value=1020):
            with self.assertRaisesRegex(ValueError, 'cooldown active'):
                collector.Collection(self.cache).receipt('opendota-2', 'opendota', second, lambda row: row)
        second.assert_not_called()
        with patch.object(collector.time, 'time', return_value=1061):
            collector.Collection(self.cache).receipt('opendota-2', 'opendota', second, lambda row: row)
        second.assert_called_once()

    def test_bad_receipts_are_rejected_before_publication_and_not_retried(self):
        fetch = Mock(return_value=b'{}')
        check = Mock(side_effect=ValueError('Source identity differs'))
        with self.assertRaisesRegex(ValueError, 'Source identity differs'):
            collector.Collection(self.cache).receipt('opendota-1', 'opendota', fetch, check)
        fetch.assert_called_once()
        self.assertFalse((self.cache / 'opendota-1.json').exists())
        with self.assertRaisesRegex(ValueError, 'Offline cache miss'):
            collector.Collection(self.cache, offline=True).receipt('opendota-1', 'opendota', fetch, check)
        fetch.assert_called_once()

    def test_stratz_failed_receipt_is_retried_from_a_fresh_staging_directory(self):
        response = [(503, {'retryAfter': '0'}), (200, {'body': '{}'})]
        staging = []

        def capture(command, **_):
            folder = Path(command[2])
            staging.append(folder)
            status, details = response.pop(0)
            (folder / 'stratz-1.json').write_text(json.dumps({'status': status, **details}), encoding='utf-8')
            return subprocess.CompletedProcess(command, 0 if status == 200 else 1)

        with patch.object(collector.subprocess, 'run', side_effect=capture):
            collection = collector.Collection(self.cache)
            row, _ = collection.receipt('stratz-1', 'stratz',
                                        lambda: collector.fetch_clock('1', self.cache, 'node', None),
                                        lambda receipt: receipt)
        self.assertEqual(row['status'], 200)
        self.assertEqual(len(set(staging)), 2)
        self.assertTrue(all(not path.exists() for path in staging))
        self.assertEqual(collection.requests, {'stratz': 2})

    def test_collect_skips_stratz_on_mismatch_and_keeps_good_receipts(self):
        maps = {row['matchId']: row for row in (match('1', '9', 10), match('2', '10', 100))}
        profile = {i: dict(move_speed=300, attack_range=150) for i in range(1, 11)}
        plan = dict(headerIds=['2'], possibleClockIds=['1'], group={'pending': ['2']}, donors=['1'])
        opendota = Mock(return_value=b'{"url":"verified"}')
        replay = Mock(return_value=b'{"url":"verified","build":"6331"}')
        clock = Mock()
        with patch.multiple(collector, fetch_opendota=opendota, fetch_replay=replay, fetch_clock=clock,
                            verify_locator=lambda _, row, **kw: row['url'],
                            captured_header=lambda _mid, _map, row: {'serverBuild': row['build']}):
            first = collector.collect(plan, maps, {'1': '6332'}, {}, profile, collector.Collection(self.cache))
            second = collector.collect(plan, maps, {'1': '6332'}, {}, profile,
                                       collector.Collection(self.cache, offline=True))
        self.assertFalse(first['ready'])
        self.assertEqual(first, second)
        opendota.assert_called_once_with('2')
        replay.assert_called_once()
        clock.assert_not_called()

    def test_collect_checks_history_only_after_replay_and_reuses_clocks(self):
        maps = {row['matchId']: row for row in (match('1', '9', 10), match('2', '10', 100))}
        profile = {i: dict(move_speed=300, attack_range=150) for i in range(1, 11)}
        plan = dict(headerIds=['2'], possibleClockIds=['1'], group={'pending': ['2']}, donors=['1'])
        order = []

        def replay(*_):
            order.append('valve')
            return b'{"url":"verified","build":"6332"}'

        def clock(mid, *_):
            order.append(mid)
            return json.dumps(dict(parsedDateTime=15, statsDateTime=20)).encode()

        with patch.multiple(collector, fetch_opendota=lambda _: b'{"url":"verified"}',
                            fetch_replay=replay, fetch_clock=clock, stratz_version=lambda: 179,
                            verify_locator=lambda _, row, **kw: row['url'],
                            captured_header=lambda _mid, _map, row: {'serverBuild': row['build']},
                            clock_row=lambda _map, row, *_args, **_kw: row):
            first = collector.collect(plan, maps, {'1': '6332'}, {}, profile, collector.Collection(self.cache))
            self.assertEqual(order, ['valve', '1'])
            self.assertTrue(first['ready'])
            second = collector.collect(plan, maps, {'1': '6332'}, {}, profile,
                                       collector.Collection(self.cache, offline=True))
            self.assertEqual(first, second)
            self.assertEqual(order, ['valve', '1'])

    def test_joint_fallback_prefers_existing_header_and_requires_verified_earlier_series(self):
        games = [match('1', 'unverified', 12), match('2', 'before-archive', 8),
                 match('3', 'verified-a', 14), match('4', 'verified-b', 16),
                 match('8', 'target', 30), match('9', 'target', 40)]
        maps = {row['matchId']: row for row in games}
        membership = {json.dumps(['opendota', row['seriesId']], separators=(',', ':')):
                      dict(status='complete_map_list', sourceMapIds=[row['matchId']])
                      for row in games[1:4]}
        state = dict(membership=membership,
                     sources={'meta': [dict(matchId=row['matchId'], leagueId='1') for row in games]})
        group = dict(targets=['8', '9'], pending=['8', '9'], historyToVerify={'8': '1'}, verifiedHistory={})
        builds = {'4': collector.BUILD, '9': collector.BUILD}
        plan = collector.jointly_supported_group(group, maps, state, builds, {}, 10 * 10**6)
        self.assertEqual(plan['historyToVerify'], {'8': ['4'], '9': ['4']})
        self.assertEqual(collector.history_ids(plan), ['4'])
        self.assertEqual(collector.request_set(plan['pending'], collector.history_ids(plan), builds, {}),
                         {('header', '8'), ('clock', '4')})

    def test_blast_collection_reuses_pinned_locator_and_fetches_clocks_only_after_build_check(self):
        maps = {row['matchId']: row for row in (match('1', 'history', 10), match('2', 'target', 30))}
        profile = {i: dict(move_speed=300, attack_range=150) for i in range(1, 11)}
        raw = b'{"url":"archive"}'
        locator = self.cache / 'opendota-1.json'
        locator.write_bytes(raw)
        plan = dict(format=collector.COLLECTION_FORMAT, leagueId='19099', build='6697',
                    providerGameVersionId=183, frozenLocators={'1': collector.sha256(raw).hexdigest()},
                    headerIds=['1'], possibleClockIds=['1'], group={'pending': ['2']}, donors=['1'])
        open_dota = Mock(side_effect=AssertionError('Frozen locator must replace the network request'))
        clock = Mock(return_value=b'{"parsedDateTime":15,"statsDateTime":20}')
        parse_clock = Mock(side_effect=lambda _, row, *args, **kwargs: row)
        for expected_build in ('6694', '6697'):
            with self.subTest(build=expected_build), TemporaryDirectory() as directory:
                replay = Mock(return_value=collector.canonical(dict(url='archive', build=expected_build)))
                collection = collector.Collection(Path(directory))
                with patch.multiple(collector, FROZEN_LOCATORS=self.cache, fetch_opendota=open_dota,
                                    fetch_replay=replay, fetch_clock=clock, clock_row=parse_clock,
                                    verify_locator=lambda _, row, **kw: row['url'],
                                    captured_header=lambda _mid, _map, row: {'serverBuild': row['build']}):
                    report = collector.collect(plan, maps, {'2': '6697'}, {}, profile, collection)
                self.assertEqual(report['ready'], expected_build == '6697')
                self.assertEqual(report['format'], collector.REPORT_FORMAT)
                self.assertEqual(collection.requests, {'valve': 1, 'stratz': 1}
                                 if expected_build == '6697' else {'valve': 1})
        open_dota.assert_not_called()
        clock.assert_called_once()
        self.assertEqual(parse_clock.call_args.kwargs, {'league': 19099, 'version': 183})

        locator.write_bytes(b'{}')
        invalid_replay = Mock()
        with patch.multiple(collector, FROZEN_LOCATORS=self.cache, fetch_opendota=open_dota,
                            fetch_replay=invalid_replay):
            with self.assertRaisesRegex(ValueError, '(?i)digest|sha|hash|source'):
                collector.collect(plan, maps, {'2': '6697'}, {}, profile, collector.Collection(self.cache))
        invalid_replay.assert_not_called()
        open_dota.assert_not_called()


    def test_whole_series_excludes_history_processed_at_first_map_start(self):
        maps = {row['matchId']: row for row in (match('1', 'history', 10),
                                                match('2', 'target', 30), match('3', 'target', 45))}
        profile = {i: dict(move_speed=300, attack_range=150) for i in range(1, 11)}
        plan = dict(format=collector.COLLECTION_FORMAT, leagueId='19422', build='6726',
                    providerGameVersionId=184, historyCutoffAtUs='30000000', headerIds=[],
                    possibleClockIds=['1'], group={'pending': ['2', '3']}, donors=['1'])
        clock = Mock(return_value=b'{"parsedDateTime":29,"statsDateTime":30}')
        with patch.multiple(collector, fetch_clock=clock, clock_row=lambda _map, row, *args, **kwargs: row):
            report = collector.collect(plan, maps, dict.fromkeys(maps, '6726'), {}, profile,
                                       collector.Collection(self.cache))
        clock.assert_called_once()
        self.assertFalse(report['ready'])
        self.assertEqual([row['history']['historyIds'] for row in report['targets']], [[], []])


    def test_collection_reuses_confirmed_history_across_series(self):
        maps = {row['matchId']: row for row in (match('1', 'confirmed', 10), match('2', 'new', 15),
                                                match('8', 'target', 30), match('9', 'target', 35))}
        profile = {i: dict(move_speed=300, attack_range=150) for i in range(1, 11)}
        plan = dict(format=collector.COLLECTION_FORMAT, leagueId='19422', build='6726',
                    providerGameVersionId=184, historyCutoffAtUs='30000000', headerIds=[],
                    possibleClockIds=['2'], group={'pending': ['8', '9']}, donors=['1', '2'])
        clock = Mock(return_value=b'{"parsedDateTime":20,"statsDateTime":22}')
        clocks = {'1': dict(parsedDateTime=12, statsDateTime=13)}
        with patch.multiple(collector, fetch_clock=clock, clock_row=lambda _map, row, *args, **kwargs: row):
            report = collector.collect(plan, maps, dict.fromkeys(maps, '6726'), clocks, profile,
                                       collector.Collection(self.cache))
        clock.assert_called_once_with('2', self.cache, 'node', None)
        self.assertTrue(report['ready'])
        self.assertEqual([row['history']['historyIds'] for row in report['targets']], [['1', '2'], ['1', '2']])


class TrainingPlanTest(unittest.TestCase):
    def test_stratz_version_uses_only_versions_effective_at_target_start(self):
        body = json.dumps({'data': {'constants': {'gameVersions': [
            {'id': 185, 'name': '7.41a', 'asOfDateTime': 25},
            {'id': 183, 'name': '7.40c', 'asOfDateTime': 10},
            {'id': 184, 'name': '7.41', 'asOfDateTime': 20},
        ]}}})
        receipt = {'catalog': {'body': body, 'sha256': sha(body.encode())}}
        with patch.object(client_6709, 'read_pinned', return_value=receipt):
            self.assertEqual(client_6709.provider_version_at(19_999_999), 183)
            with self.assertRaisesRegex(ValueError, 'Unexpected STRATZ request version'):
                client_6709.provider_version_at(20_000_000)

    def test_receipt_lookup_falls_back_when_collection_attempt_has_no_record(self):
        url = 'http://replay1.valve.net/570/9_2.dem.bz2'
        body = json.dumps(dict(match_id=9, series_id=7, leagueid=1, cluster=1, replay_salt=2, replay_url=url))
        digest = sha(body.encode())
        target = dict(matchId='9', seriesId='7', receiptSha256=digest)
        source = dict(endpoint='/matches/9', provider='opendota', payloadSha256=digest)
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            attempt = root / 'v1-retest-collection-20261106/store/outcomes/map-9.1.json'
            attempt.parent.mkdir(parents=True)
            attempt.write_text('{"record":null}', encoding='utf8')
            with self.assertRaisesRegex(ValueError, 'Missing pinned map receipt: 9'):
                archived_replay_url(target, 1, archive_root=root)
            saved = root / 'v1-historical-collection-20261106/store/records/map-9.json'
            saved.parent.mkdir(parents=True)
            saved.write_text(json.dumps(dict(observation=dict(source=source, rawBody=body))), encoding='utf8')
            self.assertEqual(archived_replay_url(target, 1, archive_root=root), url)

    def test_profile_gap_audit_requires_history_before_first_map_of_whole_series(self):
        games = [match('1', 'history', 10), match('8', 'target', 30), match('9', 'target', 40)]
        target_key = '["opendota","target"]'
        state = dict(
            sources=dict(history={'maps': games},
                         meta=[dict(matchId=row['matchId'], leagueId='event') for row in games],
                         rules={'history': {'lookbackDays': 90}},
                         **{'wallachia-full-client': {'revisions': [], 'maps': []}}),
            targets=[dict(window='train', series=target_key, id=mid) for mid in ['8', '9']],
            membership={
                '["opendota","history"]': dict(status='complete_map_list', sourceMapIds=['1']),
                target_key: dict(status='complete_map_list', sourceMapIds=['8', '9'],
                                 valveSeriesId='target', bestOf=2),
            },
        )
        catalogue = {'events': [dict(leagueId='event', providerLeagueId='1', name='Fixture')]}
        rows = {mid: {'complete': False} for mid in ['8', '9']}
        builds = dict.fromkeys(['1', '8', '9'], '6727')
        for stats_time, expected in [(35, []), (20, ['8', '9'])]:
            with self.subTest(stats_time=stats_time):
                gaps = []
                result = rank(state, rows, builds, {'1': dict(parsedDateTime=15, statsDateTime=stats_time)},
                              {}, {}, catalogue, Path('.tools'), profile_gaps=gaps)
                self.assertEqual(result, (1, {'missingClientProfile': 1}, []))
                gap, = gaps
                self.assertEqual(gap['potentialCoveredMaps'], expected)
                self.assertEqual(gap['profileStatus'], 'missingBuild')
                self.assertEqual(gap['trial'] is not None, bool(expected))

    def test_prefers_fewer_source_checks_even_when_history_uses_more_maps(self):
        target = match('9', 'target', 30)
        one_map = match('1', 'full', 10)
        first = match('2', 'radiant', 12)
        second = match('3', 'dire', 14)
        for row, hero_ids in [(first, [1, 2, 11, 12, 13, 6, 14, 15, 16, 17]),
                              (second, [3, 20, 21, 22, 23, 7, 8, 24, 25, 26])]:
            for player, hero_id in zip(row['players'], hero_ids, strict=True):
                player['heroId'] = hero_id

        trial = minimum_request_plan([target], [], [one_map, first, second],
                                     {'2': '6697', '3': '6697', '9': '6697'}, {}, lambda mid: mid == '1')
        self.assertEqual(trial['candidateEarlyIds'], ['2', '3'])
        self.assertEqual(trial['possibleClockIds'], ['2', '3'])
        self.assertEqual(trial['headerIds'], [])
        self.assertEqual(trial['sourceChecks'], 2)

    def test_never_selects_history_that_covers_only_one_target(self):
        history = match('1', 'earlier', 10)
        first = match('8', 'target', 30)
        second = match('9', 'target', 40)
        for player in second['players']:
            player['heroId'] += 10
        self.assertIsNone(minimum_request_plan([first, second], [], [history], {}, {}, lambda _: False))

    def test_explicit_four_map_budget_can_cover_two_disjoint_drafts(self):
        first = match('8', 'target', 30)
        second = match('9', 'target', 40)
        for player in second['players']:
            player['heroId'] += 20
        drafts = (
            [1, 2, 51, 52, 53, 6, 54, 55, 56, 57],
            [3, 60, 61, 62, 63, 7, 8, 64, 65, 66],
            [21, 22, 71, 72, 73, 26, 74, 75, 76, 77],
            [23, 80, 81, 82, 83, 27, 28, 84, 85, 86],
        )
        history = [match(str(index), 'earlier', index + 10) for index in range(1, 5)]
        for row, hero_ids in zip(history, drafts, strict=True):
            for player, hero_id in zip(row['players'], hero_ids, strict=True):
                player['heroId'] = hero_id

        args = ([first, second], [], history, {}, {}, lambda _: True)
        self.assertIsNone(minimum_request_plan(*args))
        self.assertEqual(minimum_request_plan(*args, max_supplements=4)['candidateEarlyIds'],
                         ['1', '2', '3', '4'])


if __name__ == '__main__':
    unittest.main()
