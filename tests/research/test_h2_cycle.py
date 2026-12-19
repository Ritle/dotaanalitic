import importlib.util
import json
from hashlib import sha256
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[2] / "tools/research/h2-vps/check-cycle.py"
spec = importlib.util.spec_from_file_location("h2_cycle", SCRIPT)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class CycleTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.report = {"checkedAt": "2026-12-19T22:46:37Z", "status": "unchanged",
                       "editions": [{"key": k, "health": "ok"} for k in sorted(check.KEYS)]}
        for key in ("registrationPerformed", "targetOutcomesRequested", "scoringPerformed", "activationAllowed"):
            self.report[key] = False
        self.first = self.save(None, self.report)
        first = patch.object(check, "FIRST", self.first)
        first.start()
        self.addCleanup(first.stop)

    def save(self, previous, report):
        raw = json.dumps({"format": "h2-publication-poll-v1", "previousSha256": previous,
                          "report": report}).encode()
        digest = sha256(raw).hexdigest()
        (self.directory / ("poll-" + digest + ".json")).write_bytes(raw)
        (self.directory / "latest.sha256").write_text(digest)
        return digest

    def cycle(self, **changes):
        report = self.report | {"checkedAt": "2026-12-19T23:47:37Z"} | changes
        digest = self.save(self.first, report)
        return digest, json.dumps({"sha256": digest, **report})

    def test_waiting_and_successful_cycle(self):
        self.assertEqual(check.verify(self.directory, "")["status"], "waiting")
        digest, journal = self.cycle()
        result = check.verify(self.directory, "systemd message\n" + journal)
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["cycleSha256"], digest)
        later = self.report | {"checkedAt": "2026-12-20T00:47:37Z"}
        self.save(digest, later)
        self.assertEqual(check.verify(self.directory, journal)["chainLinks"], 2)

    def test_edited_receipt_or_unrelated_journal_cannot_pass(self):
        digest, journal = self.cycle()
        with self.assertRaisesRegex(ValueError, "journal_mismatch"):
            check.verify(self.directory, "{}")
        path = self.directory / ("poll-" + digest + ".json")
        path.write_bytes(path.read_bytes() + b" ")
        with self.assertRaisesRegex(ValueError, "changed_receipt"):
            check.verify(self.directory, journal)

    def test_partial_sources_report_the_gap(self):
        _, journal = self.cycle(status="incomplete",
            editions=[{"key": k, "health": "incomplete"} for k in sorted(check.KEYS)])
        self.assertEqual(check.verify(self.directory, journal)["status"], "source_incomplete")

    def test_wrong_clocks_or_missing_editions_are_rejected(self):
        for changes, reason in [
            ({"checkedAt": "2026-12-19T22:50:00Z"}, "premature_poll"),
            ({"checkedAt": "2026-12-19T22:40:00Z"}, "invalid_receipt_order"),
            ({"editions": []}, "missing_edition"),
            ({"registrationPerformed": True}, "unexpected_research_action"),
        ]:
            with self.subTest(changes=changes):
                _, journal = self.cycle(**changes)
                with self.assertRaisesRegex(ValueError, reason):
                    check.verify(self.directory, journal)
