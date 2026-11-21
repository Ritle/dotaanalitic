import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
E = ROOT / "docs/evidence"


class FourEditionArchiveTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32" and (ROOT/".tools/restore-current-20261118T233000Z").is_dir(), "local Windows control dump")
    def test_dump_probe_matches_verified_control_and_reports_missing_paths(self):
        import shutil
        control = json.loads((E/"s3-09-four-edition-dump-field-control.json").read_bytes())
        dump, = (ROOT/".tools/restore-current-20261118T233000Z").rglob("*.dump")
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            project = stage/"project"
            folder = project/".tools/backups/current-20261118T233000Z"
            folder.mkdir(parents=True)
            shutil.copyfile(dump,folder/dump.name)
            altered = project/".tools/s304-history-import-apply-r1/private-before.dump"
            altered.parent.mkdir(parents=True)
            altered.write_bytes(b"changed")
            with ZipFile(E/"four-edition-dump-fields-windows.zip") as z:
                self.assertEqual(z.namelist(),["FourEditionDumpFields.exe"])
                z.extractall(stage)
            env = dict(os.environ,PATH=str(ROOT/".tools/pgsql/bin")+os.pathsep+os.environ["PATH"])
            subprocess.run([stage/"FourEditionDumpFields.exe",project,stage],env=env,check=True,capture_output=True)
            r = json.loads((stage/"four-edition-dump-fields-result.json").read_bytes())
            self.assertEqual((r["format"],r["manifestSha256"]),(control["format"],control["manifestSha256"]))
            self.assertEqual(set(r["dumpProfiles"]),{control["controlDumpSha256"]})
            p = r["dumpProfiles"][control["controlDumpSha256"]]
            self.assertEqual(p["matches"],control["matches"])
            self.assertEqual(p["copyTables"],1)
            self.assertEqual(len(r["unread"]),11)
            self.assertIn({"path":altered.relative_to(project).as_posix(),"reason":"changed_dump"},r["unread"])

    @unittest.skipUnless(sys.platform == "win32", "Windows scanner")
    def test_return_field_probe_distinguishes_time_from_series(self):
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            project = stage / "project"
            files = project / ".tools"
            sample = files / "v1-retest-freeze-20261110/bundle/frozen/input.json"
            sample.parent.mkdir(parents=True)
            (files / "s304-series-reconciliation-r1.json").write_text("{}")
            (files / "s304-corpus-quality.json").write_text("{}")
            sample.write_text(json.dumps({"fetchedAt":"2026-11-10T03:00:00.994000Z","seriesId":"994000",
                                          "private":"synthetic-do-not-export"}))
            with ZipFile(E / "four-edition-fields-windows.zip") as archive:
                self.assertEqual(archive.namelist(),["FourEditionFields.exe"])
                archive.extractall(stage)
            subprocess.run([stage/"FourEditionFields.exe",project,stage],check=True,capture_output=True)
            raw = (stage/"four-edition-bo3-fields-result.json").read_bytes()
            report = json.loads(raw)
            self.assertNotIn(b"synthetic-do-not-export",raw)
            self.assertEqual(report["format"],"four-edition-bo3-fields-v1")
            self.assertEqual(report["hits"][0]["contexts"],{"994000/fetchedat/timestamp_fraction":1,"994000/series_id/exact":1})
            self.assertIn((".tools/s304-corpus-quality.json","changed"),[(r["path"],r["reason"]) for r in report["unread"]])

    @unittest.skipUnless(sys.platform == "win32", "Windows scanner")
    def test_package_and_report_use_frozen_targets_without_source_values(self):
        git_report = json.loads((E / "s3-09-four-edition-git-archive.json").read_bytes())
        ids = git_report["targets"]
        manifest = json.dumps(ids, sort_keys=True, separators=(",", ":")).encode()
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            project = stage / "dotaanalitic"
            project.mkdir()
            (project / "example.json").write_text(json.dumps({
                "series_id":ids["openDotaSeries"][0],"note":"private-example-value",
                "tournament":"BLAST Slam IV","longNumber":"8"+ids["maps"][0]+"0"}))
            (project / ".env").write_text(ids["maps"][0])
            (project / "broken.dump").write_bytes(b"private-example-value")
            with ZipFile(E / "four-edition-bo3-windows.zip") as archive:
                self.assertEqual(archive.namelist(), ["FourEditionBO3.exe"])
                archive.extractall(stage)
            env = dict(os.environ, PATH=str(ROOT / ".tools/pgsql/bin")+os.pathsep+os.environ["PATH"])
            subprocess.run([stage/"FourEditionBO3.exe",project,stage],env=env,check=True,capture_output=True)
            raw = (stage / "four-edition-bo3-result.json").read_bytes()
            self.assertNotIn(b"private-example-value",raw)
            result = json.loads(raw)
            self.assertEqual(result["manifestSha256"],hashlib.sha256(manifest).hexdigest())
            hit, = result["hits"]
            self.assertEqual(hit["openDotaSeries"],[ids["openDotaSeries"][0]])
            self.assertEqual(hit["editionNames"],["BLAST Slam IV"])
            self.assertFalse(hit["maps"] or result["globalInventoryComplete"])
            self.assertEqual(result["archiveInventory"][0]["path"],"broken.dump")
            self.assertEqual([e["path"] for e in result["unread"]],["broken.dump"])
