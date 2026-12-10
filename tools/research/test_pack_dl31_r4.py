import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

import pack_dl31_r4 as handoff


class HandoffTest(unittest.TestCase):
    def test_pins_both_files_to_the_frozen_report(self):
        private, union = b"private fixture", b"union fixture"
        digest = lambda data: hashlib.sha256(data).hexdigest()
        report = json.dumps({"privateSha": digest(private), "registrationUnionSha256": digest(union)}).encode()
        files = {handoff.REPORT: report, handoff.PRIVATE: private, handoff.UNION: union}
        with tempfile.TemporaryDirectory() as tmp, patch.object(handoff, "REPORT_SHA", digest(report)):
            directory = Path(tmp)
            for name, data in files.items():
                (directory / name).write_bytes(data)
            self.assertEqual(handoff.verified_files(directory), files)
            for name, data in files.items():
                with self.subTest(name=name):
                    (directory / name).write_bytes(data + b" ")
                    with self.assertRaises(ValueError):
                        handoff.verified_files(directory)
                    (directory / name).write_bytes(data)

    def test_repack_and_existing_destination(self):
        files = {"first.json": b"1", "second.json": b"2"}
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "handoff.zip"
            original = handoff.pack(files, target)
            with ZipFile(target) as archive:
                restored = {name: archive.read(name) for name in archive.namelist()}
            self.assertEqual(restored, files)
            self.assertEqual(handoff.pack(restored, target), original)
            with self.assertRaises(FileExistsError):
                handoff.pack({"other.json": b"3"}, target)
            self.assertEqual(hashlib.sha256(target.read_bytes()).hexdigest(), original)
