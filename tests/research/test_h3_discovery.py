import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import run_h3_discovery as discovery


class DiscoveryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.policy = {'leagues': {'10': {'start': 100, 'end': 100000}}}
        self.row = dict(series_id=11, series_type=1, start_time=200, team_id_1=1, team_id_2=2,
                        match_ids=['101', '102'])
        self.node = dict(node_id=7, series_id=11, node_type=2, team_id_1=2, team_id_2=1,
                         is_completed=True, has_started=True, team_1_wins=2, team_2_wins=0,
                         matches=[dict(match_id=m, winning_team_id=2) for m in self.row['match_ids']])
        self.bracket = dict(info=dict(league_id=10, start_timestamp=100, end_timestamp=100000),
                            series_infos=[self.row], node_groups=[dict(nodes=[self.node], node_groups=[])])
        fake = patch.object(discovery, 'fetch_bracket', side_effect=lambda league: discovery.canonical(
            dict(bracket=self.bracket, fetchedAt='synthetic')))
        self.fetch = fake.start()
        self.addCleanup(fake.stop)
        self.guard = Mock(return_value={'eligible': ['11'], 'revisions': 1})
        self.collect = Mock(side_effect=self.receipt)

    def receipt(self, cache, row, mid, scope, now):
        start = 200 if mid == '101' else 300
        return dict(serverBuild='7000', match=dict(matchId=mid, seriesId='11', players=[],
                                                   startedAtUs=start*10**6, completedAtUs=(start+40)*10**6))

    def tick(self, now=1000):
        return discovery.tick(self.root, self.policy, guard_fn=self.guard, collect=self.collect, now=now)

    def queue(self):
        return json.loads((self.root / 'queue.json').read_bytes())

    def install_history_screen(self, status='processing_gap', **changes):
        item = dict(dict(leagueId='10', mapIds=['101', '102'], cutoffAtUs='200000000',
                         status=status), **changes)
        report = dict(format='h3-archive-clock-screen-v1', deployable=False,
                      targetOutcomesIncluded=False, series={'11': item})
        pin = discovery.digest(report)
        path = self.root / f'history-screen-{pin}.json'
        path.write_bytes(discovery.canonical(report))
        self.policy['historyScreenSha256'] = pin
        return path

    def test_defers_before_first_download_and_still_rechecks_registry(self):
        for reason in ('draft_gap', 'processing_gap', 'build_or_processing_gap', 'needs_metadata',
                       'previous_study', 'already_calibrated'):
            self.install_history_screen(reason)
            self.assertEqual(self.tick()['deferredHistory'], 1)
            self.assertEqual(self.queue()['series'][0]['historyReason'], reason)
            self.assertEqual(self.queue()['historyScreenSha256'], self.policy['historyScreenSha256'])
        self.collect.assert_not_called()
        self.assertEqual(self.guard.call_count, 6)
        self.install_history_screen('ready_for_replay_review')
        self.guard.return_value['eligible'] = []
        self.assertEqual(self.tick()['status'], 'idle')
        self.collect.assert_not_called()

    def test_changed_screen_or_series_cannot_trigger_collection(self):
        path = self.install_history_screen()
        path.write_bytes(b'{}')
        with self.assertRaisesRegex(ValueError, 'digest'):
            self.tick()
        for bad in (dict(mapIds=['102', '101']), dict(cutoffAtUs='201000000'),
                    dict(leagueId='20'), dict(bestOf=5), dict(status='unexpected')):
            self.install_history_screen(**bad)
            with self.assertRaises(ValueError):
                self.tick()
        self.collect.assert_not_called()

    def test_ewc_bo2_draw_respects_ownership_and_mode_before_download(self):
        self.row['series_type'] = 3
        self.node.update(node_type=4, team_1_wins=1, team_2_wins=1)
        self.node['matches'][1]['winning_team_id'] = 1
        for reason in ('peer_owned', 'unconfirmed_exposure', 'outside_mode', 'needs_metadata'):
            self.install_history_screen(reason, bestOf=2)
            self.assertEqual(self.tick()['deferredHistory'], 1)
            self.assertEqual(self.queue()['series'][0]['historyReason'], reason)
        self.install_history_screen(bestOf=3)
        with self.assertRaisesRegex(ValueError, 'format'):
            self.tick()
        self.collect.assert_not_called()

    def test_reserved_cached_series_cannot_supply_history(self):
        results = {'101': self.receipt(None, {}, '101', {}, 0),
                   '102': self.receipt(None, {}, '102', {}, 0)}
        results['102']['match']['seriesId'] = '12'
        for reason in ('previous_study', 'peer_owned', 'unconfirmed_exposure', 'outside_mode',
                       'already_calibrated', 'processing_gap'):
            queue = dict(series=[dict(series='11', maps=['101'], start=200),
                                 dict(series='12', maps=['102'], start=300)])
            with self.subTest(reason=reason), patch.object(discovery, 'coverage', return_value={}) as check:
                discovery.summarize(queue, results, {'11': reason})
                expected = [results['101']['match']] if reason in ('already_calibrated', 'processing_gap') else []
                check.assert_called_once_with(expected, results['102']['match'])

    def test_new_screen_continues_from_previously_downloaded_first_map(self):
        self.assertEqual(self.tick()['mapId'], '101')
        self.install_history_screen()
        self.assertEqual(self.tick()['status'], 'idle')
        self.collect.assert_called_once()
        self.install_history_screen('ready_for_replay_review')
        self.assertEqual(self.tick()['mapId'], '102')
        self.assertEqual(self.collect.call_count, 2)

    def test_deferred_target_can_still_provide_complete_cached_history(self):
        series, results = [], {}
        for sid, ids, start in [('11', ['101', '102'], 200), ('12', ['103', '104'], 500)]:
            series.append(dict(series=sid, maps=ids, start=start))
            for i, mid in enumerate(ids):
                at = start + i * 100
                results[mid] = dict(serverBuild='7000', match=dict(
                    seriesId=sid, matchId=mid, startedAtUs=at * 10**6, completedAtUs=(at+50) * 10**6, players=[]))
        discovery.summarize(dict(series=series), results, {'11': 'processing_gap'})
        self.assertNotIn('possibleHistory', series[0])
        self.assertEqual(series[1]['possibleHistory']['103']['historyIds'], ['101', '102'])

    def test_consumes_whole_series_once_without_sibling_history(self):
        self.assertEqual(self.tick()['mapId'], '101')
        self.assertEqual(self.tick()['headersVerified'], 1)
        self.assertEqual(self.tick()['status'], 'idle')
        self.assertEqual(self.collect.call_count, 2)
        self.assertEqual(self.fetch.call_count, 1)
        self.assertEqual(self.guard.call_count, 3)
        self.assertEqual(self.queue()['series'][0]['possibleHistory']['102']['historyIds'], [])
        self.assertEqual(self.queue()['admittedMaps'], 0)

    def test_rechecks_guard_before_second_map_and_reuses_prior_receipt(self):
        self.tick()
        self.guard.return_value['eligible'] = []
        self.tick()
        self.assertEqual(self.queue()['series'], [])
        self.guard.return_value['eligible'] = ['11']
        self.assertEqual(self.tick()['mapId'], '102')
        self.assertEqual(self.collect.call_count, 2)

    def test_registry_failure_stops_collection(self):
        self.guard.side_effect = ValueError('registry unavailable')
        with self.assertRaises(ValueError):
            self.tick()
        self.collect.assert_not_called()

    def test_new_completion_seen_after_refresh(self):
        self.node['is_completed'] = False
        self.tick()
        self.collect.assert_not_called()
        self.node['is_completed'] = True
        self.assertEqual(self.tick(23000)['mapId'], '101')

    def test_invalid_score_or_duplicate_map_never_reaches_worker(self):
        self.node['team_1_wins'] = 1
        self.tick()
        self.node['team_1_wins'] = 2
        self.bracket['series_infos'].append(dict(self.row, series_id=12))
        self.tick(23000)
        self.collect.assert_not_called()

    def test_waits_for_retry_and_processes_other_maps(self):
        self.collect.side_effect = ValueError('temporary')
        self.tick()
        self.collect.side_effect = self.receipt
        self.assertEqual(self.tick()['mapId'], '102')
        self.assertEqual(self.tick()['status'], 'idle')
        self.assertEqual(self.tick(1900)['headersVerified'], 1)

    def test_unchanged_report_published_only_once(self):
        self.tick()
        report = self.queue()
        expected = discovery.digest(report)
        with patch.object(discovery, 'registry_query', return_value=expected) as publish:
            discovery.publish_changes(self.root, report)
            discovery.publish_changes(self.root, dict(report, checkedAt='later'))
            publish.assert_called_once()

    def test_reserved_windows_and_protected_edition_are_denied(self):
        config = self.root / 'config.json'
        for league, start in [('15089', 100), ('10', 1796083200), ('10', 1799625600), ('10', 1800403200)]:
            config.write_bytes(discovery.canonical(dict(format='h3-replay-discovery-v1',
                leagues={league: dict(start=start, end=start + 3600)})))
            with self.assertRaises(ValueError):
                discovery.read_config(config)

    def test_closed_series_with_changed_map_list_is_checked_again(self):
        self.tick()
        self.tick()
        self.row['match_ids'][1] = '103'
        self.node['matches'][1]['match_id'] = '103'
        self.assertEqual(self.tick(23000)['status'], 'pending')
        self.assertEqual(self.tick(23000)['mapId'], '103')

    def test_active_rate_limit_prevents_requests(self):
        (self.root / '.valve-retry-after').write_text('9999999999', encoding='ascii')
        self.assertEqual(self.tick()['status'], 'cooldown')
        self.fetch.assert_not_called()
        self.collect.assert_not_called()

    def test_outside_same_build_or_after_cutoff_is_excluded(self):
        items = {}
        series = []
        for mid, start, build in [('1', 100, '7'), ('2', 150, '8'), ('3', 190, '7'), ('4', 200, '7')]:
            series.append(dict(series=mid, start=start, maps=[mid]))
            items[mid] = dict(serverBuild=build, match=dict(matchId=mid, seriesId=mid, players=[],
                              startedAtUs=start*10**6, completedAtUs=(start+10)*10**6))
        discovery.summarize(dict(series=series), items)
        self.assertEqual(series[-1]['possibleHistory']['4']['historyIds'], ['1'])

    def test_wrong_game_or_locator_rejected(self):
        self.tick()
        row = self.queue()['series'][0]
        game = dict(match_id=101, leagueid=10, league=dict(tier='premium'), lobby_type=1,
                    radiant_team_id=2, dire_team_id=1, series_id=11, series_type=1,
                    start_time=200, duration=60, cluster=1, replay_salt=5,
                    replay_url='http://replay1.valve.net/570/101_5.dem.bz2',
                    players=[dict(player_slot=slot, hero_id=slot+1, kills=0) for slot in discovery.SLOTS])
        args = (row, '101', self.policy['leagues']['10'], 1000)
        self.assertEqual(discovery.map_details(game, *args)[1], game['replay_url'])
        for change in (dict(leagueid=11), dict(league={'tier': 'amateur'}), dict(series_id=21),
                       dict(replay_url='http://example.org'), dict(start_time=201)):
            with self.assertRaises(ValueError):
                discovery.map_details(dict(game, **change), *args)
