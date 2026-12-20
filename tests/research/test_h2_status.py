import importlib.util
import json
from hashlib import sha256
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT=Path(__file__).resolve().parents[2]/"tools/research/h2-vps/publish-status.py"
spec=importlib.util.spec_from_file_location("h2_status",SCRIPT)
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class StatusTest(unittest.TestCase):
    def setUp(self):
        temporary=tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root=Path(temporary.name)
        change=patch.object(module,"STATE",self.root)
        change.start()
        self.addCleanup(change.stop)

    def save(self,status="unchanged",previous=None):
        rows=[dict(key=k,health="ok" if status=="unchanged" else "incomplete",
            provider="no_provider_stage_candidates",organizer="section_unchanged",
            stageIds=[],meetingCount=None,pairedMeetingIds=None)
            for k in ("fissure-2027-january","dreamleague-31")]
        raw=json.dumps(dict(format="h2-publication-poll-v1",previousSha256=previous,
            report=dict(status=status,checkedAt="2026-12-19T23:47:29Z",editions=rows))).encode()
        digest=sha256(raw).hexdigest()
        (self.root/("poll-"+digest+".json")).write_bytes(raw)
        (self.root/"latest.sha256").write_text(digest)
        return digest

    def system(self,*args,**kwargs):
        self.assertEqual(args[0],"systemctl")
        if "list-timers" in args:return '[{"next":0}]'
        if "-p" in args and "Result" in args:return "success"
        return "ActiveState=active\nUnitFileState=enabled"

    def test_reads_only_systemd_and_saved_receipts_with_unknown_counts(self):
        digest=self.save()
        with patch.object(module,"run",side_effect=self.system):
            result=module.collect()
        self.assertFalse(result["receiptError"])
        self.assertEqual(result["lastSuccessfulAt"],"2026-12-19T23:47:29Z")
        self.assertEqual(result["lastPoll"]["sha256"],digest)
        self.assertEqual(result["lastPoll"]["editions"][0]["stages"],0)
        self.assertIsNone(result["lastPoll"]["editions"][0]["pairs"])

    def test_source_failure_keeps_prior_success_and_corruption_is_visible(self):
        first=self.save()
        latest=self.save("incomplete",first)
        with patch.object(module,"run",side_effect=self.system):
            result=module.collect()
            self.assertEqual(result["lastPoll"]["status"],"incomplete")
            self.assertIsNotNone(result["lastSuccessfulAt"])
            path=self.root/("poll-"+latest+".json")
            path.write_bytes(path.read_bytes()+b" ")
            self.assertTrue(module.collect()["receiptError"])

    def test_missing_receipt_and_timer_failure_are_explicit(self):
        with patch.object(module,"run",side_effect=OSError):
            result=module.collect()
        self.assertEqual(result["timer"],"unknown")
        self.assertIsNone(result["lastPoll"])
        self.assertTrue(result["receiptError"])

    def test_invalid_source_codes_and_unexpected_editions_are_rejected(self):
        digest=self.save()
        raw=module.load_receipt(digest)
        raw["report"]["editions"][0]["provider"]="unexpected private text"
        with self.assertRaises(ValueError):module.summarize(digest,raw)

    def test_sql_contains_only_encoded_body_and_known_identifiers(self):
        snapshot={"text":"'; DROP TABLE important; --"}
        sql=module.statement(snapshot)
        self.assertNotIn("DROP TABLE",sql)
        self.assertIn(json.dumps(snapshot,separators=(",",":"),ensure_ascii=True).encode().hex(),sql)
        self.assertIn("SET LOCAL statement_timeout='4s'",sql)
