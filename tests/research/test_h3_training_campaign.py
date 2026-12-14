import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import run_h3_training_campaign as campaign
import run_h3_training_campaign_queue as queue


class CoverageCampaignTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        self.context = dict(builds={}, clocks={}, maps={}, profile={}, profiles={}, sources={}, state={})
        self.progress = dict(status='running', strictEligibleMaps=0, baseline={'maps': 118, 'wholeSeries': 56},
                             rounds=[], pending=None)
        self.plan = dict(seriesId='10', group={'targets': ['1', '2']}, sourceChecks=5)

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


class CampaignQueueTest(unittest.TestCase):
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


if __name__ == '__main__':
    unittest.main()
