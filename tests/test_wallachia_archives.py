import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("archives", ROOT / "tools/research/wallachia_archive_local.py")
archives = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archives)
E = ROOT / "docs/evidence"


class ArchiveTests(unittest.TestCase):
    def test_local_review_and_incomplete_return(self):
        local = json.loads((E / "s3-09-wallachia-archive-counterparts.json").read_bytes())
        self.assertEqual(len(local["counterparts"]) + len(local["withoutCounterpart"]), 153)
        self.assertEqual(len(local["dumpProfiles"]), 2)
        self.assertFalse(local["oldPcHashesVerified"])
        working = local["dumpProfiles"]["6403c3a93354e248d844f0a9fe15732f47be9d2d8c40ede5d2ebd9afccd98668"]
        self.assertEqual(working["matches"]["955857/v1_retest_model_artifacts/hex64"], 1)
        self.assertEqual(working["matches"]["987996/series_provision_batches/timestamp_fraction"], 1)
        # A synthetic return that only has the same files as this PC cannot close the inventory.
        report = {"format": "wallachia-archived-files-v1", "globalInventoryComplete": False,
                  "manifestSha256": "ec9c331975ade2b640667902d0920743e699ec2827fa28e9817e741ff24c9f3b",
                  "hits": local["counterparts"], "dumpProfiles": local["dumpProfiles"],
                  "unread": [{"path": p} for p in local["withoutCounterpart"]]}
        partial = archives.compare(report, local)
        self.assertEqual(len(partial["shaMatchedLocal"]), 112)
        self.assertFalse(partial["registered"] or partial["globalInventoryComplete"])
        for field in ("hits", "unread", "dumpProfiles"):
            bad = copy.deepcopy(report)
            bad[field].clear()
            with self.assertRaises(ValueError):
                archives.compare(bad, local)

    @unittest.skipUnless(sys.platform == "win32", "Windows executable")
    def test_partly_readable_project_keeps_missing_and_corrupt_dumps_open(self):
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            with ZipFile(E / "wallachia-archives-windows.zip") as z:
                self.assertEqual(z.namelist(), ["WallachiaArchives.exe"])
                z.extractall(stage)
            project = stage / "dotaanalitic"
            bad = ".tools/v1-retest-runtime-20261110/before.dump"
            (project / bad).parent.mkdir(parents=True)
            (project / bad).write_bytes(b"not a PostgreSQL archive; private-test-value")
            env = dict(os.environ, PATH=str(ROOT / ".tools/pgsql/bin") + os.pathsep + os.environ["PATH"])
            subprocess.run([stage / "WallachiaArchives.exe", stage, stage], env=env, check=True, capture_output=True)
            data = (stage / "wallachia-archives-result.json").read_bytes()
            self.assertNotIn(b"private-test-value", data)
            r = json.loads(data)
            self.assertEqual(len(r["unread"]), 153)
            self.assertEqual([h["path"] for h in r["hits"]], [bad])
            self.assertFalse(r["dumpProfiles"] or r["globalInventoryComplete"])
            self.assertIn(bad, [e["path"] for e in r["unread"] if e["reason"] == "incomplete_public_copy"])


if __name__ == "__main__":
    unittest.main()
