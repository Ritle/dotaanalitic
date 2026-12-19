"""Read-only Linux preflight for the first H2 publication monitor installation."""
from datetime import datetime, timezone
import json
import os
import stat
import subprocess
import sys

NODE = "/opt/dota-dl30-runtime/bin/node"
CREDENTIAL = "/etc/credstore.encrypted/pandascore.token"
USER = "dota-schedule"
DB = "dota_operations_stage"
TARGETS = ("/opt/dota-h2/current", "/etc/dota-h2/organizers", "/var/lib/dota-h2")
UNITS = ("dota-h2-publications.timer", "dota-h2-publications.service")

# Match schedule-cache.ts and ingestion/src/quota.ts. Some grants are column-only.
COUNTERS = {"minute_used", "day_used", "month_used"}
STARTS = {"minute_start", "day_start", "month_start"}
COMMON = {"next_request_at", "blocked_until"}
REQUIRED = {
    "pandascore_request_quota": {
        "insert": {"singleton"}, "update": COMMON | {"hour_start", "requests_used"},
    },
    "provider_quotas": {
        "insert": STARTS | {"provider"}, "update": COMMON | STARTS | COUNTERS,
    },
}

# Read only catalog metadata. Do not acquire the collector's lock or reserve quota.
SQL = """
BEGIN READ ONLY;
SET LOCAL statement_timeout = '4s';
SELECT json_build_object(
    'role', current_user, 'database', current_database(),
    'version', current_setting('server_version_num'),
    'readOnly', current_setting('transaction_read_only') = 'on',
    'writableServer', NOT pg_is_in_recovery() AND current_setting('default_transaction_read_only') = 'off',
    'canLock', has_function_privilege('pg_try_advisory_xact_lock(integer,integer)', 'EXECUTE'),
    'columns', (SELECT json_object_agg(c.relname || '.' || a.attname, json_build_object(
        'select', has_column_privilege(c.oid, a.attnum, 'SELECT'),
        'insert', has_column_privilege(c.oid, a.attnum, 'INSERT'),
        'update', has_column_privilege(c.oid, a.attnum, 'UPDATE')))
        FROM pg_class c JOIN pg_attribute a ON c.oid = a.attrelid
        WHERE c.relnamespace = 'public'::regnamespace
          AND c.relname IN ('pandascore_request_quota', 'provider_quotas')
          AND c.relkind IN ('r','p') AND pg_table_is_visible(c.oid) AND NOT row_security_active(c.oid)
          AND a.attnum > 0 AND NOT a.attisdropped)
);
ROLLBACK;
"""


def missing_access(data):
    issues = []
    if data["role"] != USER or data["database"] != DB or not data["readOnly"]:
        return ["unexpected_connection"]
    if not data["writableServer"]:
        issues.append("read_only_server")
    if not data["canLock"]:
        issues.append("lock_permission")
    columns = data["columns"] or {}
    for table, required in REQUIRED.items():
        for column in sorted(required["insert"] | required["update"]):
            key = table + "." + column
            for action in ("select", "insert", "update"):
                if action == "select" or column in required[action]:
                    if columns.get(key, {}).get(action) is not True:
                        issues.append(key + "." + action)
    return issues


def credential_ready():
    try:
        info = os.lstat(CREDENTIAL)
    except FileNotFoundError:
        return False
    return (stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_size > 0
            and stat.S_IMODE(info.st_mode) in (0o400, 0o600))


def command(*args, service=False, sql=None):
    if service:
        args = ("runuser", "-u", USER, "-g", USER, "--", "/usr/bin/env", "-i",
                "PATH=/usr/bin:/bin", "PGCONNECT_TIMEOUT=5", "PGPASSFILE=/nonexistent/h2.pgpass", *args)
    result = subprocess.run(args, cwd="/", input=sql, text=True, capture_output=True,
                            env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"},
                            timeout=12, check=True)
    return result.stdout.strip()


def check_host():
    report = {"checkedAt": datetime.now(timezone.utc).isoformat(), "issues": []}
    issues = report["issues"]
    probe = "credential_metadata"
    try:
        if not credential_ready():
            issues.append("credential_metadata")
        probe = "systemd"
        report["systemd"] = command("systemd-analyze", "--version").splitlines()[0]
        for unit in UNITS:
            state = command("systemctl", "show", unit, "-p", "LoadState", "-p", "ActiveState")
            if set(state.splitlines()) != {"LoadState=not-found", "ActiveState=inactive"}:
                issues.append("existing_unit:" + unit)
        for path in TARGETS:
            try:
                os.lstat(path)
            except FileNotFoundError:
                continue
            issues.append("existing_path:" + path)
        probe = "clock"
        if command("timedatectl", "show", "--property=NTPSynchronized", "--value") != "yes":
            issues.append("clock_not_synchronized")
        probe = "node"
        report["node"] = command(NODE, "--permission", "--no-global-search-paths", "--input-type=module",
                                 "--eval", "if(!process.permission) process.exit(1); console.log(process.version)",
                                 service=True)
        if tuple(map(int, report["node"].removeprefix("v").split("."))) < (22, 12, 0):
            issues.append("node_version")
        probe = "python"
        report["python"] = command("python3", "-I", "-B", "-c",
                                   "import sys; print(sys.version.split()[0]); sys.exit(sys.version_info < (3, 11))",
                                   service=True)
        probe = "postgres"
        db = json.loads(command("psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                                "-h", "/var/run/postgresql", "-U", USER, "-d", DB, sql=SQL, service=True))
        report["postgresVersionNum"] = db["version"]
        issues.extend(missing_access(db))
    except (OSError, subprocess.SubprocessError, KeyError, ValueError, TypeError, IndexError):
        # Do not forward process output, connection diagnostics or environment.
        issues.append("failed:" + probe)
    report["status"] = "blocked" if issues else "ready_for_replay"
    return report


if __name__ == "__main__":
    result = check_host()
    print(json.dumps(result))
    sys.exit(bool(result["issues"]))
