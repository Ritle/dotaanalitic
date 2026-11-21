import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "docs/evidence"


class OldPcReview(unittest.TestCase):
    def test_native_archive_is_bound_to_the_returned_report(self):
        audit = json.loads((EVIDENCE / "s3-09-wallachia-old-pc-native-review.json").read_bytes())
        self.assertEqual(16, len({r["path"] for r in audit["verified"]}))
        self.assertEqual(5048, sum(r["projectedRows"] for r in audit["verified"]))
        self.assertTrue(all(not r["nativeMapMatches"] and not r["nativeSeriesMatches"] for r in audit["verified"]))
        self.assertFalse(audit["globalInventoryComplete"])

    @unittest.skipUnless(sys.platform == "win32", "packaged Windows scanner")
    def test_large_input_private_values_nested_json_and_changed_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            project = base / "dotaanalitic"
            tools = project / ".tools"
            tools.mkdir(parents=True)
            pinned = ".tools/s304-series-reconciliation-r1.json"
            (project / pinned).write_text("{}", encoding="ascii")
            (tools / "steam-archived-event.html").write_text("Wallachia сезон 3", encoding="utf-8")
            (tools / "valve-archived-notes.html").write_bytes("Wallachia сезон 4".encode("cp1251"))
            source = ".tools/v1-retest-freeze-20261110/bundle/frozen/input.json"
            frozen = project / source
            frozen.parent.mkdir(parents=True)
            with frozen.open("wb") as f:
                f.write(b"\xef\xbb\xbf{")
                for _ in range(49):
                    f.write(b" " * 1048576)
                f.write(json.dumps({"private-note": "never-transfer-this", "seriesKey": '["opendota","1138841"]',
                                    "series_id": 956520, "sha256": "a" * 30 + "956520" + "a" * 28,
                                    "rawBody": '{"series_id":"956520","series_id":956520}'}).encode()[1:])
            with ZipFile(EVIDENCE / "wallachia-fields-windows.zip") as z:
                self.assertEqual(z.namelist(), ["WallachiaFields.exe"])
                z.extractall(base)
            exe = base / "WallachiaFields.exe"
            # The parent and the project itself are both valid selections.
            subprocess.run([exe, base, base], capture_output=True, check=True, timeout=120)
            raw = (base / "wallachia-fields-result.json").read_bytes()
            for secret in [b"never-transfer-this", b"private-note", b'"rawBody"']:
                self.assertNotIn(secret, raw)
            report = json.loads(raw)
            self.assertEqual(report["format"], "wallachia-fields-screen-v1")
            self.assertFalse(report["globalInventoryComplete"])
            self.assertEqual(len(report["hits"]) + len(report["unread"]), 85)
            html = [r for r in report["hits"] if r["path"].endswith(".html")]
            self.assertEqual({r["textEncoding"] for r in html}, {"utf-8", "assumed-windows-1251"})
            self.assertEqual({key for r in html for key in r["contexts"]}, {"season-3/text_untyped/edition_name", "season-4/text_untyped/edition_name"})
            row = next(r for r in report["hits"] if r["path"] == source)
            self.assertFalse(row["hashPinned"])
            self.assertEqual(row["contexts"], {"956520/series_id/exact": 3, "956520/digest/hex64/substring": 1,
                                              "1138841/series_key/tuple_opendota": 1})
            self.assertIn((pinned, "changed"), [(r["path"], r["reason"]) for r in report["unread"]])
            frozen.write_text('{"bad":', encoding="ascii")
            subprocess.run([exe, project, base], capture_output=True, check=True, timeout=30)
            latest = json.loads((base / "wallachia-fields-result-1.json").read_bytes())
            self.assertIn(source, [r["path"] for r in latest["unread"]])
            self.assertNotIn(source, [r["path"] for r in latest["hits"]])


if __name__ == "__main__":
    unittest.main()
