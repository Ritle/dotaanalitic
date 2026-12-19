import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[2] / 'tools/research/h2-vps/verify.py'
spec = importlib.util.spec_from_file_location('h2_verify', SCRIPT)
verify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify)


class PublicationPackageTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        root = patch.object(verify, 'ROOT', self.root)
        root.start()
        self.addCleanup(root.stop)
        self.manifest = self.root / 'SHA256SUMS'
        self.payload = self.root / 'sample' / 'pinned.json'
        self.payload.parent.mkdir()
        self.payload.write_bytes(b'{}')
        self.checksums = (verify.digest(b'{}') + '  sample/pinned.json\n').encode()

    def test_refuses_checkout_or_unlisted_file_before_opening_payload(self):
        (self.root / '.env').write_text('fixture only')
        with patch.object(Path, 'read_bytes', autospec=True, return_value=self.checksums) as read:
            with self.assertRaisesRegex(ValueError, 'missing_manifest'):
                verify.inventory()
            read.assert_not_called()
            self.manifest.write_bytes(self.checksums)
            with self.assertRaisesRegex(ValueError, 'manifest_mismatch'):
                verify.inventory()
            read.assert_called_once_with(self.manifest)

    def test_exact_inventory_requires_unchanged_files(self):
        self.manifest.write_bytes(self.checksums)
        self.assertEqual(verify.inventory(), {'sample/pinned.json': b'{}', 'SHA256SUMS': self.checksums})
        self.payload.write_bytes(b'[]')
        with self.assertRaisesRegex(ValueError, 'manifest_mismatch'):
            verify.inventory()
        self.payload.unlink()
        with self.assertRaisesRegex(ValueError, 'manifest_mismatch'):
            verify.inventory()
