"""Publish a small H2 status snapshot. Never request data from game providers."""
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys

STATE = Path("/var/lib/dota-h2")


def run(*args, input=None):
    return subprocess.check_output(args, input=input, text=True, stderr=subprocess.PIPE, timeout=12).strip()


def code(value):
    if not isinstance(value, str) or not re.fullmatch("[a-z][a-z0-9_]{0,79}", value):
        raise ValueError("invalid_status")
    return value


def load_receipt(digest):
    if not isinstance(digest, str) or not re.fullmatch("[a-f0-9]{64}", digest):
        raise ValueError("invalid_digest")
    raw = (STATE / ("poll-" + digest + ".json")).read_bytes()
    if len(raw) > 1024 * 1024 or sha256(raw).hexdigest() != digest:
        raise ValueError("invalid_receipt")
    result = json.loads(raw)
    if result["format"] != "h2-publication-poll-v1":
        raise ValueError("invalid_receipt")
    return result


def summarize(digest, data):
    report = data["report"]
    def count(value):
        if value is None:
            return None
        if not isinstance(value, list):
            raise ValueError("invalid_count")
        return len(value)
    rows = []
    for row in report["editions"]:
        if row["key"] not in ("fissure-2027-january", "dreamleague-31") or row["health"] not in ("ok","closed","incomplete"):
            raise ValueError("invalid_edition")
        meetings = row["meetingCount"]
        if meetings is not None and (type(meetings) is not int or meetings < 0):
            raise ValueError("invalid_meetings")
        rows.append(dict(key=row["key"],health=row["health"],provider=code(row["provider"]),
            organizer=code(row["organizer"]),stages=count(row["stageIds"]),meetings=meetings,
            pairs=count(row["pairedMeetingIds"])))
    if len(rows) != 2 or len({r["key"] for r in rows}) != 2:
        raise ValueError("missing_edition")
    if report["status"] not in ("unchanged","changed","incomplete","closed"):
        raise ValueError("invalid_poll_status")
    at = datetime.fromisoformat(report["checkedAt"].replace("Z","+00:00"))
    if at.tzinfo is None:
        raise ValueError("missing_timezone")
    return dict(checkedAt=report["checkedAt"],sha256=digest,status=report["status"],editions=rows)


def collect():
    now = datetime.now(timezone.utc)
    result = dict(format="h2-monitor-status-v1",observedAt=now.isoformat(),
        timer="unknown",enabled=None,nextAt=None,service="unknown",receiptError=False,
        lastSuccessfulAt=None,lastPoll=None)
    try:
        values = dict(line.split("=",1) for line in run("systemctl","show","dota-h2-publications.timer",
            "-p","ActiveState","-p","UnitFileState").splitlines())
        result["timer"] = values["ActiveState"] if values["ActiveState"] in ("active","inactive","failed") else "unknown"
        result["enabled"] = values["UnitFileState"] == "enabled"
        service = run("systemctl","show","dota-h2-publications.service","-p","Result","--value")
        result["service"] = "success" if service == "success" else "failed" if service else "unknown"
        timers = json.loads(run("systemctl","list-timers","--all","--no-pager","--output=json","dota-h2-publications.timer"))
        if timers and isinstance(timers[0]["next"], int) and timers[0]["next"] > 0:
            result["nextAt"] = datetime.fromtimestamp(timers[0]["next"]/1000000,timezone.utc).isoformat()
    except (OSError,ValueError,KeyError,subprocess.SubprocessError):
        pass
    try:
        digest = (STATE / "latest.sha256").read_text().strip()
        data = load_receipt(digest)
        latest = summarize(digest,data)
        if datetime.fromisoformat(latest["checkedAt"].replace("Z","+00:00")) > now:
            raise ValueError("future_poll")
        result["lastPoll"] = latest
        visited = set()
        for _ in range(128):
            if digest in visited:
                raise ValueError("receipt_loop")
            visited.add(digest)
            poll = summarize(digest,data)
            if poll["status"] in ("unchanged","changed") and all(r["health"]=="ok" for r in poll["editions"]):
                result["lastSuccessfulAt"] = poll["checkedAt"]
                break
            digest = data["previousSha256"]
            if digest is None:
                break
            data = load_receipt(digest)
    except (OSError,ValueError,KeyError,TypeError):
        result["receiptError"] = True
    return result


def statement(snapshot):
    text = json.dumps(snapshot,separators=(",",":"),ensure_ascii=True)
    raw = text.encode("utf-8")
    if len(raw) > 16384:
        raise ValueError("status_too_large")
    return ("BEGIN; SET LOCAL statement_timeout='4s'; "
        "INSERT INTO h2_monitor.status(singleton,payload_text,payload_sha256) VALUES(true,"
        "convert_from(decode('" + raw.hex() + "','hex'),'UTF8'),'" + sha256(raw).hexdigest() + "') "
        "ON CONFLICT(singleton) DO UPDATE SET payload_text=EXCLUDED.payload_text,"
        "payload_sha256=EXCLUDED.payload_sha256,published_at=clock_timestamp(); COMMIT;")


if __name__ == "__main__":
    try:
        snapshot = collect()
        run("psql","-X","-w","-q","-v","ON_ERROR_STOP=1","-h","/var/run/postgresql",
            "-U","dota-schedule","-d","dota_operations_stage",input=statement(snapshot))
        print("h2_status_published")
    except (OSError,ValueError,TypeError,subprocess.SubprocessError):
        print("h2_status_publish_failed",file=sys.stderr)
        sys.exit(1)
