from contextlib import chdir
from hashlib import sha1, sha256
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import run_h3_training_campaign as campaign
import run_h3_training_campaign_queue as queue


class ArchiveContinuityTest(unittest.TestCase):
    def test_only_verified_identical_tracker_revisions_extend_the_window(self):
        primary, mirrored, next_tracker, next_dotabuff = ('a' * 40, 'b' * 40, 'c' * 40, 'd' * 40)
        tracker_log = [
            {'sha': primary, 'commit': {'message': '6324 | release', 'committer': {'date': '2025-02-19T05:55:07Z'}}},
            {'sha': mirrored, 'commit': {'message': '6324 | rescan', 'committer': {'date': '2025-02-19T17:14:16Z'}}},
            {'sha': next_tracker, 'commit': {'message': '6325 | release', 'committer': {'date': '2025-02-19T20:21:38Z'}}},
        ]
        dotabuff_log = [
            {'sha': next_dotabuff, 'commit': {'message': 'Client 6325', 'committer': {'date': '2025-02-19T20:20:31Z'}}},
        ]
        with TemporaryDirectory() as temp:
            root = Path(temp)
            archive = {'directory': str(root), 'trackerRevision': primary, 'dotabuffRevision': 'e' * 40,
                       'nextTrackerRevision': next_tracker, 'files': {}}
            receipt_files = {}
            for name, raw in (('steam.inf', b'client'), ('pak01_dir.txt', b'index')):
                (root / name).write_bytes(raw)
                archive['files'][name] = sha256(raw).hexdigest()
                path = f'game/dota/{name}'
                receipt_files[name] = {
                    'path': path, 'size': len(raw), 'type': 'file',
                    'sha': sha1(f'blob {len(raw)}\0'.encode() + raw).hexdigest(),
                    'download_url': f'https://raw.githubusercontent.com/SteamTracking/GameTracking-Dota2/{mirrored}/{path}',
                }
            for name, data in (('tracker-commits.json', tracker_log), ('dotabuff-commits.json', dotabuff_log)):
                raw = json.dumps(data).encode()
                (root / name).write_bytes(raw)
                archive['files'][name] = sha256(raw).hexdigest()
            client = {'steamTrackingCommitAt': '2025-02-19T05:55:07Z', 'dotabuffCommitAt': '2025-02-19T06:00:29Z'}
            policy = {'build': '6324', 'archive': archive}
            proof_path = root / 'tracker-continuity.json'
            proof = {'equivalentRevisions': [{'revision': mirrored, 'files': receipt_files}],
                     'nextDotabuffRevision': next_dotabuff}
            with patch.object(campaign, 'read_archived_profile', return_value=(client, {})):
                with self.assertRaisesRegex(ValueError, 'Invalid archive search window'):
                    campaign.load_profile(policy, {})
                proof_raw = json.dumps(proof).encode()
                proof_path.write_bytes(proof_raw)
                archive['continuitySha256'] = sha256(proof_raw).hexdigest()
                metadata, _, _ = campaign.load_profile(policy, {})
                self.assertEqual(metadata['requestSearchWindow'],
                                 {'startAt': '2025-02-19T06:00:29Z', 'endAt': '2025-02-19T20:20:31Z'})
                self.assertEqual(metadata['equivalentTrackerRevisions'], [mirrored])
                with self.assertRaisesRegex(ValueError, 'Invalid archive search window'):
                    campaign.load_profile({**policy, 'archive': {**archive, 'nextTrackerRevision': mirrored}}, {})
                receipt_files['pak01_dir.txt']['sha'] = '0' * 40
                proof_raw = json.dumps(proof).encode()
                proof_path.write_bytes(proof_raw)
                archive['continuitySha256'] = sha256(proof_raw).hexdigest()
                with self.assertRaisesRegex(ValueError, 'Archived Tracker resource differs'):
                    campaign.load_profile(policy, {})


class CoverageCampaignTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        self.context = dict(builds={}, clocks={}, maps={}, profile={}, profiles={}, sources={}, state={})
        self.progress = dict(status='running', strictEligibleMaps=0, baseline={'maps': 118, 'wholeSeries': 56},
                             rounds=[], pending=None)
        self.plan = dict(seriesId='10', group={'targets': ['1', '2']}, sourceChecks=5)

    def test_four_map_history_budget_requires_one_pinned_series(self):
        policy = dict(format='h3-training-campaign-v1', name='pilot',
                      scope='exposed_development_only', build='6725', providerLeagueId='19422',
                      maxSeries=1, maxPlannedSourceChecks=12,
                      archive={'directory': '.tools/h3-birmingham-6725',
                               'files': dict.fromkeys(('tracker-commits.json', 'dotabuff-commits.json',
                                                       'steam.inf', 'pak01_dir.txt', 'npc_heroes.txt'), 'a' * 64)})
        path = self.state / 'pilot.json'
        with patch.object(campaign, 'POLICIES', self.state):
            path.write_text(json.dumps(policy), encoding='utf8')
            self.assertEqual(campaign.read_policy('pilot')[0], policy)
            for change in (
                {'maxSupplementalMaps': 4},
                {'maxSupplementalMaps': 5, 'targetSeriesId': '1077862'},
                {'maxSupplementalMaps': 4, 'targetSeriesId': '1077862', 'maxSeries': 2},
            ):
                with self.subTest(change=change):
                    path.write_text(json.dumps({**policy, **change}), encoding='utf8')
                    with self.assertRaises(ValueError):
                        campaign.read_policy('pilot')
            pinned = {**policy, 'maxSupplementalMaps': 4, 'targetSeriesId': '1077862'}
            path.write_text(json.dumps(pinned), encoding='utf8')
            self.assertEqual(campaign.read_policy('pilot')[0], pinned)

    def test_pilot_ranks_only_the_named_series(self):
        self.context.update(
            policy={'build': '6725', 'targetSeriesId': '1077862', 'maxSupplementalMaps': 4},
            state={'targets': [{'series': '["opendota","1077861"]'}, {'series': '["opendota","1077862"]'}]},
            rows={}, bounds=(1, 2), events={}, event={'leagueId': 'birmingham'}, locators={}, eligible=set())
        with patch.object(campaign, 'rank', return_value=(0, {}, [])) as rank:
            self.assertEqual(campaign.select_plan(self.context, self.progress, {}, {}), (None, 'exhausted'))
        self.assertEqual(rank.call_args.args[0]['targets'], [{'series': '["opendota","1077862"]'}])
        self.assertEqual(rank.call_args.kwargs['max_supplements'], 4)

    def test_advances_only_after_matching_offline_evidence(self):
        def replay(plan, maps, builds, clocks, profile, collector, **kwargs):
            builds['1'] = '6772'
            return {'ready': True, 'sameProof': True}

        with patch.object(campaign, 'select_plan', side_effect=[(self.plan, 'running'), (None, 'exhausted')]), \
                patch.object(campaign, 'collect', side_effect=replay) as collect, \
                patch.object(campaign, 'audit_rows',
                             return_value=({'strictEligibleMaps': 0}, {'1': {'complete': True}, '2': {'complete': True}})), \
                patch.object(campaign, 'training_whole_series', return_value={'series': ['["opendota","10"]']}):
            result = campaign.advance(self.context, self.progress, self.state)
            self.assertEqual(result['rounds'][0]['decision'], 'accepted')
            self.assertEqual(campaign.coverage(result), {'maps': 120, 'wholeSeries': 57})
            self.assertFalse(collect.call_args_list[0].args[5].offline)
            self.assertTrue(collect.call_args_list[1].args[5].offline)
            campaign.advance(self.context, result, self.state)
            self.assertEqual(result['status'], 'exhausted')
            self.assertEqual(collect.call_count, 2)

    def test_interrupted_series_keeps_frozen_plan_and_exhausts_retry_budget(self):
        with patch.object(campaign, 'select_plan', return_value=(self.plan, 'running')), \
                patch.object(campaign, 'collect', side_effect=ValueError('bad provider response')):
            for attempt in range(campaign.MAX_ATTEMPTS - 1):
                result = campaign.advance(self.context, self.progress, self.state)
                self.assertEqual(result['pending']['attempts'], attempt + 1)
                self.assertEqual(result['pending']['plan'], self.plan)
                self.assertEqual(result['rounds'], [])
            result = campaign.advance(self.context, self.progress, self.state)
        self.assertIsNone(result['pending'])
        self.assertEqual(result['rounds'][0]['decision'], 'collectionFailed')
        self.assertEqual(campaign.coverage(result), self.progress['baseline'])

    def test_divergent_replay_cannot_admit_series(self):
        with patch.object(campaign, 'select_plan', return_value=(self.plan, 'running')), \
                patch.object(campaign, 'collect', side_effect=[{'ready': True}, {'ready': False}]):
            with self.assertRaisesRegex(ValueError, 'Offline replay differs'):
                campaign.advance(self.context, self.progress, self.state)
        saved = json.loads((self.state / 'progress.json').read_bytes())
        self.assertEqual(saved['rounds'], [])

    def test_seeded_receipts_reach_both_passes_without_provider_calls(self):
        primary = b'{"build":"6772"}'
        extra = b'{"differentSeries":true}'
        self.context['seedReceipts'] = {'1.json': primary, '3.json': extra}
        self.plan.update(headerIds=['1'], possibleClockIds=[])

        def replay(plan, maps, builds, clocks, profile, collector, **kwargs):
            fetched = Mock(side_effect=AssertionError('Provider should not be called for a seed'))
            receipt, digest = collector.receipt('1', 'valve', fetched, lambda raw: raw)
            self.assertEqual(receipt, {'build': '6772'})
            self.assertEqual(digest, sha256(primary).hexdigest())
            fetched.assert_not_called()
            builds['1'] = receipt['build']
            return {'ready': True}

        with patch.object(campaign, 'select_plan', return_value=(self.plan, 'running')), \
                patch.object(campaign, 'collect', side_effect=replay), \
                patch.object(campaign, 'audit_rows',
                             return_value=({'strictEligibleMaps': 0}, {'1': {'complete': True}, '2': {'complete': True}})), \
                patch.object(campaign, 'training_whole_series', return_value={'series': ['["opendota","10"]']}):
            result = campaign.advance(self.context, self.progress, self.state)

        self.assertEqual(result['rounds'][0]['decision'], 'accepted')
        self.assertEqual(result['rounds'][0]['providerAttempts'], {})
        self.assertEqual((self.state / 'receipts' / '1.json').read_bytes(), primary)
        self.assertFalse((self.state / 'receipts' / '3.json').exists())

    def test_rejects_out_of_scope_corrupt_or_conflicting_receipts(self):
        with chdir(self.state):
            root = Path('.tools/h3-seed')
            root.mkdir(parents=True)
            path = root / 'opendota-12.json'
            raw = b'{"match_id":12}'
            path.write_bytes(raw)
            policy = {'receiptSeed': {'directory': root.as_posix(),
                                      'files': {path.name: sha256(raw).hexdigest()}}}
            receipt = campaign.load_receipt_seed(policy, {'12'})
            with self.assertRaisesRegex(ValueError, 'Invalid seeded campaign receipt'):
                campaign.load_receipt_seed(policy, {'13'})
            with self.assertRaisesRegex(ValueError, 'Cached campaign receipt differs'):
                path.write_bytes(b'{"match_id":13}')
                campaign.seed_series_receipts(root, receipt, dict(headerIds=['12'], possibleClockIds=[]))
            with self.assertRaisesRegex(ValueError, 'checksum differs'):
                campaign.load_receipt_seed(policy, {'12'})


class CampaignQueueTest(unittest.TestCase):
    def test_signed_registry_job_keeps_first_binding_and_respects_local_job(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            inbox, state = root / 'inbox', root / 'state'
            inbox.mkdir()
            state.mkdir()
            job = {'format': 'h3-training-campaign-job-v1', 'campaign': 'sample',
                   'archiveSha256': '1' * 64, 'manifestSha256': None, 'policySha256': '2' * 64}
            original = json.dumps(job).encode()
            replacement = json.dumps({**job, 'archiveSha256': '3' * 64}).encode()
            allowed = root / 'allowed-signers'
            allowed.touch()

            with patch.object(queue, 'verify_submission', side_effect=[ValueError('bad signature'),
                                                                        original, replacement, replacement]):
                jobs = list(queue.campaign_jobs(inbox, state, allowed, lambda: [b'bad', b'first', b'other']))
                self.assertEqual(jobs, [(job, sha256(original).hexdigest())])
                self.assertEqual(list(queue.campaign_jobs(inbox, state, allowed, lambda: [b'other'])), [])

            (inbox / 'sample.json').write_bytes(replacement)
            with patch.object(queue, 'verify_submission', return_value=original):
                jobs = list(queue.campaign_jobs(inbox, state, allowed, lambda: [b'first']))
                self.assertEqual([digest for _, digest in jobs], [sha256(replacement).hexdigest()])

    def test_keeps_publication_outbox_and_leaves_terminal_job_idle(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            inbox, state = root / 'inbox', root / 'state'
            inbox.mkdir()
            state.mkdir()
            (inbox / 'sample.json').write_text(json.dumps({
                'format': 'h3-training-campaign-job-v1', 'campaign': 'sample', 'archiveSha256': '1' * 64,
                'manifestSha256': None, 'policySha256': '2' * 64,
            }))
            result = {'status': 'exhausted', 'rounds': [], 'trainingWholeSeries': {'maps': 118, 'wholeSeries': 56}}
            worker = Mock(return_value=result)
            publish = Mock(side_effect=[ValueError('registry unavailable'), '3' * 64])
            with patch.object(queue, 'worktree_for', return_value=root):
                self.assertEqual(queue.run_queue(inbox, state, None, worker=worker, publish=publish), 1)
                self.assertEqual(queue.run_queue(inbox, state, None, worker=worker, publish=publish), 0)
                self.assertEqual(queue.run_queue(inbox, state, None, worker=worker, publish=publish), 0)
            worker.assert_called_once()
            self.assertEqual(publish.call_count, 2)


class CampaignHandoffTest(unittest.TestCase):
    def test_inherits_only_complete_accepted_series_with_timely_history(self):
        key, other = '["opendota","10"]', '["opendota","11"]'
        mids = ['1', '2']
        state = dict(
            sourcePinsSha256='1' * 64,
            sources={'history': {'maps': [{'matchId': mid, 'startedAtUs': '200000000'} for mid in mids]},
                     'meta': [{'matchId': mid, 'leagueId': 'wallachia'} for mid in ('1', '2', '3')]},
            targets=[dict(id=mid, series=key, window='train') for mid in mids]
                    + [dict(id='3', series=other, window='train')],
            membership={
                key: {'status': 'complete_map_list', 'valveSeriesId': '10', 'sourceMapIds': mids},
                other: {'status': 'complete_map_list', 'valveSeriesId': '11', 'sourceMapIds': ['3']},
            },
        )
        rows = {r['id']: {**r, 'complete': False} for r in state['targets']}
        verified_rows = {mid: {**row, 'complete': True} for mid, row in rows.items()}
        client = {'build': '6772'}
        previous = {'build': '6772', 'providerLeagueId': '19543'}
        plan = dict(seriesId='10', group={'targets': mids, 'pending': mids}, build='6772', leagueId='19543',
                    policySha256='2' * 64, sourcePinsSha256=state['sourcePinsSha256'], window='train',
                    headerIds=['1', '2', '3'], possibleClockIds=['3'], donors=['3'], historyCutoffAtUs='200000000')
        checksum = campaign.digest(plan)
        observation = dict(seriesId='10', targets=mids, plan=plan, planSha256=checksum, decision='accepted',
                           headers={mid: {'serverBuild': '6772'} for mid in ('1', '2', '3')},
                           historicalClocks={'3': {'parsedDateTime': 100, 'statsDateTime': 120}},
                           result={'ready': True, 'planSha256': checksum, 'targets': [
                               {'matchId': mid, 'build': '6772', 'profile': {},
                                'history': {'covered': True, 'historyIds': ['3']}} for mid in mids]})
        report = dict(sourcePinsSha256=state['sourcePinsSha256'], policySha256=plan['policySha256'],
                      strictEligibleMaps=0, baseline={'maps': 0, 'wholeSeries': 0}, archiveProfile=client,
                      rounds=[observation], trainingWholeSeries={'maps': 2, 'wholeSeries': 1})
        initial = {'strictEligibleMaps': 0}
        baseline = {**report['baseline'], 'series': []}
        with patch.object(campaign, 'campaign_predecessors', return_value=[(previous, report)]), \
                patch.object(campaign, 'read_pinned', return_value={'events': [
                    {'providerLeagueId': '19543', 'leagueId': 'wallachia'}]}), \
                patch.object(campaign, 'load_profile', return_value=(client, {}, (0, 1))), \
                patch.object(campaign, 'audit_rows', return_value=(initial, verified_rows)):
            inherited, totals = campaign.inherit_campaigns({}, state, {}, {}, {}, initial, rows, baseline)
            self.assertEqual(totals, {'maps': 2, 'wholeSeries': 1, 'series': [key]})
            self.assertFalse(inherited['3']['complete'])
            observation['historicalClocks']['3']['statsDateTime'] = 200
            with self.assertRaisesRegex(ValueError, 'lacks timely evidence'):
                campaign.inherit_campaigns({}, state, {}, {}, {}, initial, rows, baseline)


if __name__ == '__main__':
    unittest.main()
