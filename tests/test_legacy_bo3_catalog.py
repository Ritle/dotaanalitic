import gzip
import hashlib
import io
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools/research"))
from legacy_bo3_catalog import Screen, scan
from legacy_bo3_event_records import inspect as inspect_records

PANEL = {"rows": [{"editionId": "12548", "seriesId": "123456", "meetingId": "234567",
                   "mapIds": ["1234567890", "1234567891"]}]}


class ArchiveScreenTests(unittest.TestCase):
    def inspect(self, data, name="example.json"):
        findings = set()
        Screen(PANEL["rows"]).inspect(data, name, findings)
        return findings

    def test_numeric_fields_and_record_local_outcome(self):
        body = b'[{"series_id":"123456","score":0},{"matchId":"1234567891"},{"gold":234567},{"id":12345678909}]'
        result = self.inspect(body)
        self.assertIn(("result_field_same_record", "series", "123456"), result)
        self.assertIn(("typed_reference", "map", "1234567891"), result)
        self.assertIn(("other_field", "gold", "234567"), result)
        self.assertFalse(any("1234567890" in r for r in result))

    def test_archive_and_compressed_csv_return_identifiers_only(self):
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, "w") as archive:
            archive.writestr("Singapore.csv.gz", gzip.compress(b"meetingId,winner\n234567,PRIVATE_WINNER_VALUE\n"))
        result = self.inspect(stream.getvalue(), "transfer.zip")
        self.assertIn(("result_field_same_record", "meeting", "234567"), result)
        self.assertIn(("name_reference", "12906"), result)
        self.assertNotIn("PRIVATE_WINNER_VALUE", repr(result))

    def test_untyped_tokens_and_edition_name_are_not_automatic_exclusions(self):
        result = self.inspect(b'{"note":"Riyadh event, review 234567","mapIds":["1234567890"]}')
        self.assertEqual(result, {("name_reference","14391"), ("untyped_token","234567"),
                                  ("typed_reference","map","1234567890")})

    def test_edition_result_requires_same_record_and_preserves_no_label(self):
        separate = [{"league": "14268", "id": "1234567890"}, {"winner": "PRIVATE"}]
        records = set()
        inspect_records(json.dumps(separate).encode(), records)
        self.assertEqual(records, set())
        raw = json.dumps({"league":"14268", "id":"1234567891", "radiant_win":False,
                          "provider_series_id":"123456"})
        inspect_records(json.dumps({"rawBody":raw}).encode(), records)
        self.assertEqual(records, {("14268","1234567891","123456")})

    def test_excluded_missing_changed_and_relocated_content(self):
        data = b'{"seriesId":"123456"}'
        sha = hashlib.sha256(data).hexdigest()
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            catalog = {"files":[{"sha256":sha, "bytes":len(data), "sourcePaths":[{"pc":"pc2","path":"copy.json"}],
                                 "location":{"kind":"direct"}}]}
            (base / "copy.json").write_bytes(data.replace(b"123456", b"234567"))
            self.assertEqual(scan(catalog,PANEL,base,base)["statusCounts"], {"missing_copy":1})
            (base / sha).write_bytes(data)
            self.assertEqual(scan(catalog,PANEL,base,base)["statusCounts"], {"screened":1})
            catalog["files"][0]["exclusion"] = "database_dump"
            self.assertEqual(scan(catalog,PANEL,base,base)["entries"][0]["findings"], [])


if __name__ == "__main__":
    unittest.main()
