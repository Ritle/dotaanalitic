import hashlib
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
SOURCE = ROOT / "tools/research"
ZIP = ROOT / "docs/evidence/wallachia-receipts-windows.zip"
spec = importlib.util.spec_from_file_location("receipt_review", SOURCE / "wallachia_receipt_review.py")
reviewer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reviewer)


def sha(value):
    return hashlib.sha256(value).hexdigest()


class IntakeTests(unittest.TestCase):
    def test_complete_partial_and_tampered_synthetic_results(self):
        rows = []
        for row in reviewer.receipt_plan():
            hit = dict(row)
            hit["fields"] = {"players[]." + log + "[].ehandle": 1 for log in hit.pop("logs")}
            rows.append(hit)
        report = {"format": "wallachia-original-receipts-v1", "globalInventoryComplete": False, "manifestSha256":
                  "ec9c331975ade2b640667902d0920743e699ec2827fa28e9817e741ff24c9f3b",
                  "hits": rows, "unread": [], "counts": {"textFiles": 4}}
        verified = reviewer.review(report)
        self.assertEqual(verified["provisionalReady"], 111)
        self.assertFalse(verified["registered"] or verified["globalInventoryComplete"])
        for edit in ("fileSha", "rawSha", "fields", "path"):
            changed = copy.deepcopy(report)
            changed["hits"][0][edit] = changed["hits"][1]["path"] if edit == "path" else "wrong"
            with self.assertRaises(ValueError):
                reviewer.review(changed)
        missing = next(r for r in rows if r["map"] == "8922940920")
        report["hits"].remove(missing)
        report["counts"]["textFiles"] = 3
        report["unread"].append({"path": missing["path"], "reason": "file_hash_mismatch"})
        partial = reviewer.review(report)
        self.assertEqual((partial["confirmedFiles"], partial["provisionalReady"]), (3, 110))
        self.assertNotIn("969082", partial["releasedMeetings"])

@unittest.skipUnless(sys.platform == "win32", "Windows receipt scanner")
class ReceiptTests(unittest.TestCase):
    def test_original_binding_and_field_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "dotaanalitic"
            (root / ".tools").mkdir(parents=True)
            rows = []
            for tag in ("valid", "wrong-field", "wrong-raw", "extra", "wrong-map", "changed"):
                path = ".tools/" + tag + ".json"
                event = {"ehandle": 123456}
                left = {"other": 123456} if tag == "wrong-field" else event
                body = {"match_id": 15 if tag == "wrong-map" else 10, "series_id": 20,
                        "players": [{"obs_log": [event], "obs_left_log": [left]}]}
                raw = json.dumps(body)
                envelope = {"record": {"observation": {"rawBody": raw}}, "private": "private-test-value"}
                if tag == "extra":
                    envelope["extra"] = 123456
                content = json.dumps(envelope).encode()
                (root / path).write_bytes(content)
                rows.append(dict(path=path, fileSha="0" * 64 if tag == "changed" else sha(content),
                                 rawSha="0" * 64 if tag == "wrong-raw" else sha(raw.encode()),
                                 map="10", series="20", token="123456", logs=["obs_left_log", "obs_log"]))
            (base / "plan.json").write_text(json.dumps(rows), encoding="utf8")
            exe = base / "test.exe"
            subprocess.run([Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework/v4.0.30319/csc.exe",
                            "/nologo", "/define:RECEIPT_REVIEW", "/codepage:65001", "/out:" + str(exe),
                            "/resource:plan.json,receipts.json", "/reference:System.Web.Extensions.dll",
                            "/reference:System.Windows.Forms.dll", "/reference:System.Runtime.Serialization.dll",
                            SOURCE / "WallachiaScan.cs", SOURCE / "WallachiaReceipts.cs"], cwd=base, check=True)
            subprocess.run([exe, base, base], capture_output=True, check=True)
            result = (base / "wallachia-receipts-result.json").read_bytes()
            self.assertNotIn(b"private-test-value", result)
            report = json.loads(result)
            self.assertEqual([r["path"] for r in report["hits"]], [rows[0]["path"]])
            self.assertEqual(report["hits"][0]["fields"], {"players[].obs_left_log[].ehandle": 1,
                                                           "players[].obs_log[].ehandle": 1})
            self.assertEqual([r["reason"] for r in report["unread"]],
                             ["ward_fields", "raw_body_binding", "envelope_count", "native_identity", "file_hash_mismatch"])
            with ZipFile(ZIP) as bundle:
                self.assertEqual(bundle.namelist(), ["WallachiaReceipts.exe"])
                bundle.extractall(base)
            subprocess.run([base / "WallachiaReceipts.exe", root, base], capture_output=True, check=True)
            actual = json.loads((base / "wallachia-receipts-result-1.json").read_bytes())
            self.assertEqual(actual["format"], "wallachia-original-receipts-v1")
            self.assertFalse(actual["hits"])
            self.assertEqual(len(set(r["path"] for r in actual["unread"])), 4)


if __name__ == "__main__":
    unittest.main()
