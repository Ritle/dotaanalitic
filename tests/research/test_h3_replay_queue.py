import io
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


MODULE = Path(__file__).resolve().parents[2] / 'tools' / 'research' / 'run_h3_replay_queue.py'
SPEC = importlib.util.spec_from_file_location('run_h3_replay_queue', MODULE)
queue = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(queue)


def digest(value):
    return sha256(value).hexdigest()


def make_archive(path, *, kind=tarfile.REGTYPE):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w:gz') as archive:
        entry = tarfile.TarInfo(path)
        entry.type = kind
        entry.linkname = 'elsewhere' if kind == tarfile.SYMTYPE else ''
        entry.size = 0 if entry.linkname else 4
        archive.addfile(entry, io.BytesIO(b'test'))
    return out.getvalue()


class ReplayQueueTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.queue = root / 'inbox'
        self.state = root / 'state'
        self.queue.mkdir()
        self.state.mkdir()
        self.blob = make_archive('.tools/input.json')
        self.sha = digest(self.blob)
        self.result = b'{"ok":true}\n'
        self.requests = []

    def put_job(self, batch, **overrides):
        path = self.queue / f'{batch}.json'
        path.write_text(json.dumps({
            'format': queue.JOB_FORMAT, 'batch': batch, 'archiveSha256': self.sha,
            'manifestSha256': None, 'reportSha256': digest(self.result), **overrides,
        }), encoding='utf-8')
        return path

    def fetch(self, expected):
        self.requests.append(expected)
        return self.blob

    def verify(self, worktree, _batch):
        self.assertEqual((worktree / '.tools' / 'input.json').read_bytes(), b'test')
        path = worktree / 'report.json'
        path.write_bytes(self.result)
        return path

    def run_queue(self):
        return queue.run_queue(self.queue, self.state, self.fetch, self.verify)

    def test_completed_job_skips_download_on_next_tick(self):
        self.put_job('first')
        self.assertEqual(self.run_queue(), 0)
        report = self.state / 's3-04-h3-first.json'
        self.assertEqual(report.read_bytes(), self.result)
        stamp = report.stat().st_mtime_ns
        self.assertEqual(self.run_queue(), 0)
        self.assertEqual(report.stat().st_mtime_ns, stamp)
        self.assertEqual(self.requests, [self.sha])

    def test_corrupt_archive_stops_retries_without_blocking_next_job(self):
        self.put_job('first', archiveSha256='0' * 64)
        self.put_job('second')
        for _ in range(queue.MAX_ATTEMPTS):
            self.assertEqual(self.run_queue(), 1)
        self.assertFalse((self.state / 's3-04-h3-first.json').exists())
        self.assertEqual(self.run_queue(), 0)
        self.assertTrue((self.state / 's3-04-h3-second.json').exists())
        self.assertEqual(self.requests, ['0' * 64] * queue.MAX_ATTEMPTS + [self.sha])

    def test_wrong_report_digest_preserves_prior_result(self):
        self.put_job('first', reportSha256='0' * 64)
        self.assertEqual(self.run_queue(), 1)
        report = self.state / 's3-04-h3-first.json'
        self.assertFalse(report.exists())
        report.write_bytes(self.result)
        self.assertEqual(self.run_queue(), 1)
        self.assertEqual(report.read_bytes(), self.result)
        self.assertEqual(self.requests, [self.sha])

    def test_rejects_traversal_and_symlinks(self):
        source = self.state / 'archive.tar.gz'
        for blob in (make_archive('.tools/../../escape'), make_archive('tools/link', kind=tarfile.SYMTYPE)):
            source.write_bytes(blob)
            with self.assertRaisesRegex(ValueError, 'Unsupported or duplicate archive path'):
                queue.unpack(source, self.state / 'snapshot')
        self.assertFalse((self.state / 'escape').exists())

    def test_multipart_preserves_order_and_checks_binding(self):
        parts = [b'first' * 70, b'second' * 60]
        expected = digest(b''.join(parts))
        manifest = json.dumps({
            'format': 'shared-research-multipart-v1', 'sha256': expected,
            'bytes': sum(map(len, parts)),
            'parts': [{'sha256': digest(part), 'bytes': len(part)} for part in parts],
        }).encode()
        objects = {digest(item): item for item in [manifest, *parts]}
        job = {'archiveSha256': expected, 'manifestSha256': digest(manifest)}
        target = self.state / 'download.tar.gz'
        with patch.object(queue, 'MAX_ARTIFACT', 500):
            queue.download(job, target, objects.__getitem__)
            self.assertEqual(target.read_bytes(), b''.join(parts))
            job['archiveSha256'] = '0' * 64
            with self.assertRaisesRegex(ValueError, 'Multipart manifest differs'):
                queue.download(job, target, objects.__getitem__)


if __name__ == '__main__':
    unittest.main()
