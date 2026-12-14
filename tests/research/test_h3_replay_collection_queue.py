import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import Mock, patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import run_h3_replay_collection_queue as queue


def snapshot():
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
        for path, data in ((queue.COLLECTOR, b'collector'),
                           ('.tools/h3-dreamleague25-952377/retained.json', b'{}')):
            member = tarfile.TarInfo(path)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    return buffer.getvalue()


class CollectionQueueTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.inbox = root / 'inbox'
        self.state = root / 'state'
        self.inbox.mkdir()
        self.state.mkdir()
        self.archive = snapshot()
        self.archive_sha = hashlib.sha256(self.archive).hexdigest()
        self.fetch = Mock(return_value=self.archive)

    def add_job(self, batch, **overrides):
        job = dict(format=queue.JOB_FORMAT, batch=batch, archiveSha256=self.archive_sha, manifestSha256=None,
                   seriesId='952377', afterSeriesId='952582', planSha256='a' * 64)
        job.update(overrides)
        (self.inbox / (batch + '.json')).write_text(json.dumps(job), encoding='utf-8')
        return job

    def complete(self, job, worktree, cache, credential):
        self.assertTrue((worktree / queue.COLLECTOR).exists())
        self.assertEqual((cache / 'retained.json').read_bytes(), b'{}')
        self.assertIsNone(credential)
        (cache / f"collection-{job['planSha256']}.json").write_text(json.dumps(
            dict(format=queue.REPORT_FORMAT, planSha256=job['planSha256'], ready=True)), encoding='utf-8')
        return {'opendota': 1}

    def test_completed_job_is_verified_without_fetch_or_collection(self):
        self.add_job('first')
        collect = Mock(side_effect=self.complete)
        self.assertEqual(queue.run_queue(self.inbox, self.state, None, self.fetch, collect), 0)
        completed = self.state / 'reports' / 'first'
        stamp = json.loads((completed / 'completion.json').read_bytes())
        self.assertEqual(stamp['providerAttempts'], {'opendota': 1})
        report = completed / 'report.json'
        before = report.stat().st_mtime_ns
        self.assertEqual(queue.run_queue(self.inbox, self.state, None, self.fetch, collect), 0)
        self.assertEqual(report.stat().st_mtime_ns, before)
        self.fetch.assert_called_once_with(self.archive_sha)
        collect.assert_called_once()

    def test_reuses_partial_cache_and_skips_persistent_provider_cooldown(self):
        self.add_job('first')

        def partial(job, worktree, cache, credential):
            (cache / 'completed-input.json').write_text('{}', encoding='utf-8')
            (cache / '.opendota-retry-after').write_text(str(time.time() + 60), encoding='ascii')

        collect = Mock(side_effect=partial)
        self.assertEqual(queue.run_queue(self.inbox, self.state, None, self.fetch, collect), 0)
        self.assertFalse(any((self.state / 'failures').iterdir()))
        self.assertEqual(queue.run_queue(self.inbox, self.state, None, self.fetch, collect), 0)
        collect.assert_called_once()
        cache, = (self.state / 'caches').iterdir()
        (cache / '.opendota-retry-after').unlink()

        def resumed(job, worktree, cache, credential):
            self.assertTrue((cache / 'completed-input.json').exists())
            return self.complete(job, worktree, cache, credential)

        self.assertEqual(queue.run_queue(self.inbox, self.state, None, self.fetch, resumed), 0)
        self.fetch.assert_called_once_with(self.archive_sha)

    def test_wrong_report_plan_is_not_published(self):
        self.add_job('first')

        def wrong(job, worktree, cache, credential):
            self.complete(job, worktree, cache, credential)
            (cache / f"collection-{job['planSha256']}.json").write_text(json.dumps(
                dict(format=queue.REPORT_FORMAT, planSha256='b' * 64, ready=True)), encoding='utf-8')
            return {}

        self.assertEqual(queue.run_queue(self.inbox, self.state, None, self.fetch, wrong), 1)
        self.assertFalse((self.state / 'reports' / 'first').exists())

    def test_publishes_training_collection_report_for_blast(self):
        self.add_job('blast6', seriesId='1061873', afterSeriesId='952663')

        def finish(job, worktree, cache, credential):
            report = dict(format='h3-training-collection-report-v1', planSha256=job['planSha256'], ready=False)
            (cache / f"collection-{job['planSha256']}.json").write_text(json.dumps(report), encoding='utf-8')
            return {'valve': 1}

        self.assertEqual(queue.run_queue(self.inbox, self.state, None, self.fetch, finish), 0)
        completion = json.loads((self.state / 'reports' / 'blast6' / 'completion.json').read_bytes())
        self.assertFalse(completion['ready'])
        self.assertEqual(completion['providerAttempts'], {'valve': 1})

    def test_credential_is_passed_as_a_file_to_the_trusted_command(self):
        job = self.add_job('first')
        credential = self.state / 'stratz.env'
        credential.write_text('fixture', encoding='utf-8')
        cache = self.state / 'batch-cache'
        report = cache / f"collection-{job['planSha256']}.json"
        result = Mock(returncode=0, stdout=json.dumps(
            dict(report=str(report), ready=True, providerAttempts={})).encode())
        with patch.object(queue.subprocess, 'run', return_value=result) as run:
            self.assertEqual(queue.run_collector(job, self.state, cache, credential), {})
        command = run.call_args.args[0]
        self.assertEqual(command[-2:], ['--env-file', str(credential)])
        self.assertNotIn('fixture', ' '.join(command))


if __name__ == '__main__':
    unittest.main()
