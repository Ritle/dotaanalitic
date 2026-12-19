"""Verify the first autonomous H2 cycle using saved receipts and systemd journal."""
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
import subprocess
import sys
from pathlib import Path

FIRST = "98acdd2cd3d509fe2f8c4b64ae09efd240b7af684c0cbed8de12b9c43f54f138"
KEYS = {"fissure-2027-january", "dreamleague-31"}


def instant(value):
    value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if value.tzinfo is None:
        raise ValueError("missing_timezone")
    return value


def receipt(directory, digest):
    if not isinstance(digest, str) or not re.fullmatch("[a-f0-9]{64}", digest):
        raise ValueError("invalid_digest")
    raw = (directory / ("poll-" + digest + ".json")).read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError("changed_receipt")
    data = json.loads(raw)
    if data["format"] != "h2-publication-poll-v1":
        raise ValueError("unexpected_receipt")
    return data


def verify(directory, journal):
    current = (directory / "latest.sha256").read_text().strip()
    links, seen = [], set()
    for _ in range(128):
        if current in seen:
            raise ValueError("receipt_loop")
        seen.add(current)
        data = receipt(directory, current)
        if current == FIRST:
            if data["previousSha256"] is not None:
                raise ValueError("changed_first_receipt")
            initial = data
            break
        links.append((current, data))
        current = data["previousSha256"]
    else:
        raise ValueError("chain_too_long")
    if not links:
        return {"status": "waiting", "firstSha256": FIRST}
    ordered = list(reversed(links))
    before = initial["report"]["checkedAt"]
    previous = FIRST
    for digest, data in ordered:
        if data["previousSha256"] != previous or instant(data["report"]["checkedAt"]) <= instant(before):
            raise ValueError("invalid_receipt_order")
        before, previous = data["report"]["checkedAt"], digest
    digest, data = ordered[0]
    report = data["report"]
    if (instant(report["checkedAt"]) - instant(initial["report"]["checkedAt"])).total_seconds() < 3600:
        raise ValueError("premature_poll")
    if {r["key"] for r in report["editions"]} != KEYS or len(report["editions"]) != 2:
        raise ValueError("missing_edition")
    if any(report[k] is not False for k in ("registrationPerformed", "targetOutcomesRequested",
                                           "scoringPerformed", "activationAllowed")):
        raise ValueError("unexpected_research_action")
    records = []
    for line in journal.splitlines():
        try:
            records.append(json.loads(line))
        except ValueError:
            continue
    if {"sha256": digest, **report} not in records:
        raise ValueError("journal_mismatch")
    healthy = report["status"] in ("unchanged", "changed") and all(r["health"] == "ok" for r in report["editions"])
    return {"status": "passed" if healthy else "source_incomplete", "firstSha256": FIRST,
            "cycleSha256": digest, "checkedAt": report["checkedAt"], "chainLinks": len(links),
            "journalMatches": True, "editions": report["editions"]}


def main():
    directory = Path("/var/lib/dota-h2")
    output = Path("/var/lib/dota-h2-check/first-cycle.json")
    result = {"verifiedAt": datetime.now(timezone.utc).isoformat()}
    try:
        log = subprocess.check_output(["journalctl", "--no-pager", "-u", "dota-h2-publications.service",
            "--since", "2026-12-19 22:46:00 UTC", "-n", "512", "-o", "cat"],
            timeout=15, text=True)
        result.update(verify(directory, log))
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        result["status"] = "verification_failed"
    with output.open("x", encoding="utf-8") as file:
        json.dump(result, file, indent=2)
        file.write("\n")
    print(json.dumps(result))
    return 0 if result["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
