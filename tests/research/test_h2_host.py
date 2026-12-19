import configparser
import importlib.util
import json
from pathlib import Path
import stat
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[2] / "tools/research/h2-vps/check-host.py"
spec = importlib.util.spec_from_file_location("h2_host", SCRIPT)
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


def grants():
    # Grants from install-schedule-feed.sql and install-dl30-feed-results.sql.
    columns = {}
    for table, names, writable in [
        ("pandascore_request_quota", "singleton hour_start requests_used next_request_at blocked_until",
         {"singleton"}),
        ("provider_quotas", "provider minute_start day_start month_start minute_used day_used month_used "
         "next_request_at blocked_until", {"provider", "minute_start", "day_start", "month_start"}),
    ]:
        for name in names.split():
            columns[table + "." + name] = {
                "select": True, "insert": name in writable, "update": name != "provider",
            }
    return {"role": "dota-schedule", "database": "dota_operations_stage", "readOnly": True,
            "canLock": True, "writableServer": True, "version": "160016", "columns": columns}


class HostChecks(unittest.TestCase):
    def test_preflight_targets_the_shipped_units(self):
        config = configparser.ConfigParser(interpolation=None)
        paths = [SCRIPT.parent / name for name in host.UNITS]
        self.assertEqual(len(config.read(paths, encoding="utf-8")), 2)
        service = config["Service"]
        self.assertEqual(config["Timer"]["Unit"], host.UNITS[1])
        self.assertEqual(service["ExecStart"].split()[0], host.NODE)
        self.assertEqual((service["User"], service["Group"]), (host.USER, host.USER))
        self.assertEqual(service["LoadCredentialEncrypted"], "pandascore.token:" + host.CREDENTIAL)
        self.assertIn(service["WorkingDirectory"], host.TARGETS)
        self.assertIn("/var/lib/" + service["StateDirectory"], host.TARGETS)

    def test_quota_grants_include_column_specific_inserts(self):
        data = grants()
        self.assertEqual(host.missing_access(data), [])
        data["columns"]["provider_quotas.month_start"]["insert"] = False
        data["columns"]["pandascore_request_quota.blocked_until"]["update"] = False
        self.assertCountEqual(host.missing_access(data), [
            "provider_quotas.month_start.insert", "pandascore_request_quota.blocked_until.update",
        ])
        data["columns"] = None
        self.assertIn("provider_quotas.provider.select", host.missing_access(data))

    def test_wrong_role_replica_or_missing_lock_rights_block(self):
        for changes, reason in [
            ({"role": "postgres"}, "unexpected_connection"),
            ({"readOnly": False}, "unexpected_connection"),
            ({"database": "postgres"}, "unexpected_connection"),
            ({"writableServer": False}, "read_only_server"),
            ({"canLock": False}, "lock_permission"),
        ]:
            with self.subTest(changes=changes):
                self.assertEqual(host.missing_access(grants() | changes), [reason])

    def test_credential_metadata_only(self):
        with patch("builtins.open", side_effect=AssertionError("unexpected file read")), \
                patch.object(host.os, "lstat") as metadata:
            for mode, uid, size, expected in [
                (stat.S_IFREG | 0o600, 0, 40, True), (stat.S_IFREG | 0o400, 0, 40, True),
                (stat.S_IFREG | 0o644, 0, 40, False), (stat.S_IFLNK | 0o600, 0, 40, False),
                (stat.S_IFREG | 0o600, 1, 40, False), (stat.S_IFREG | 0o600, 0, 0, False),
            ]:
                metadata.return_value = SimpleNamespace(st_mode=mode, st_uid=uid, st_size=size)
                self.assertEqual(host.credential_ready(), expected)
            metadata.side_effect = FileNotFoundError()
            self.assertFalse(host.credential_ready())

    def test_first_install_only_and_sanitized_errors(self):
        empty = "LoadState=not-found\nActiveState=inactive"
        outputs = ["systemd 255", empty, empty, "yes", "v22.23.5", "3.12.3", json.dumps(grants())]
        with patch.object(host, "credential_ready", return_value=True), \
                patch.object(host.os, "lstat", side_effect=FileNotFoundError()), \
                patch.object(host, "command") as run:
            run.side_effect = outputs
            self.assertEqual(host.check_host()["status"], "ready_for_replay")
            self.assertTrue(run.call_args.kwargs["service"])
            self.assertIn("BEGIN READ ONLY;", run.call_args.kwargs["sql"])
            self.assertIn("ROLLBACK;", run.call_args.kwargs["sql"])
            run.side_effect = ["systemd 255", "LoadState=loaded\nActiveState=active", empty,
                               "no", "v20.12.1", "3.12.3", subprocess.CalledProcessError(1, "private")]
            result = host.check_host()
            self.assertEqual(result["status"], "blocked")
            self.assertCountEqual(result["issues"], ["existing_unit:dota-h2-publications.timer",
                                                      "clock_not_synchronized", "node_version", "failed:postgres"])
            self.assertNotIn("private", json.dumps(result))

    def test_preexisting_state_requires_review_even_without_units(self):
        empty = "LoadState=not-found\nActiveState=inactive"
        with patch.object(host, "credential_ready", return_value=True), \
                patch.object(host.os, "lstat", side_effect=[FileNotFoundError(), FileNotFoundError(), object()]), \
                patch.object(host, "command", side_effect=[
                    "systemd 255", empty, empty, "yes", "v22.23.5", "3.12.3", json.dumps(grants())]):
            result = host.check_host()
            self.assertEqual(result["status"], "blocked")
            self.assertEqual(result["issues"], ["existing_path:/var/lib/dota-h2"])
