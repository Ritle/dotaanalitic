"""Verify the old-PC receipt report against the exact scanner plan."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

EVIDENCE = Path(__file__).resolve().parents[2] / "docs/evidence"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def receipt_plan(evidence=EVIDENCE):
    returned = subprocess.check_output(["git", "show", "24c72dc9e4caea9b6859b6b1b4630386bfcc12a1:docs/evidence/wallachia-fields-result.json"], cwd=evidence)
    require(hashlib.sha256(returned).hexdigest() == "c7bc23f2d3e613cf415744a578d0bf610730c57960bcc0cbed29d95f757c61bb", "field report hash")
    external = (evidence / "s3-09-wallachia-nontarget-receipt-fields.json").read_bytes()
    require(hashlib.sha256(external).hexdigest() == "cc8359e2c03cd6f0f7bb6fbe9623b02824d778b98ffd869016d220125ca46008", "non-target receipt hash")
    plan = []
    sources = json.loads(returned)["hits"]
    for ref in json.loads(external):
        if ref["id"] not in {"8719688162", "8697789792", "8922940920"}:
            continue
        logs = sorted(field.split(".")[2] for field in ref["fields"])
        require(logs in (["obs_left_log", "obs_log"], ["sen_left_log", "sen_log"]), "unexpected ward fields")
        for row in sources:
            if "/map-" + ref["id"] + "." in row["path"]:
                require(row["contexts"] == {ref["token"] + "/other/exact": 2}, "unexpected original contexts")
                plan.append(dict(path=row["path"], fileSha=row["sha256"], rawSha=ref["archiveSha256"],
                                 map=ref["id"], series=ref["series"], token=ref["token"], logs=logs))
    require(len({r["path"] for r in plan}) == len(plan) == 4, "expected four pinned files")
    return plan


def review(report):
    plan = {row["path"]: row for row in receipt_plan()}
    require(report["format"] == "wallachia-original-receipts-v1" and report["globalInventoryComplete"] is False and
            report["manifestSha256"] == "ec9c331975ade2b640667902d0920743e699ec2827fa28e9817e741ff24c9f3b", "wrong manifest")
    hits, unread = report["hits"], report["unread"]
    paths = [row["path"] for row in hits + unread]
    require(len(paths) == len(plan) and set(paths) == set(plan) and report["counts"]["textFiles"] == len(hits),
            "missing or duplicate source")
    for row in hits:
        expected = plan[row["path"]]
        require(all(row[k] == expected[k] for k in ("fileSha", "rawSha", "map", "series", "token")), "source binding")
        fields = {"players[]." + log + "[].ehandle": 1 for log in expected["logs"]}
        require(row["fields"] == fields and all(type(n) is int for n in row["fields"].values()), "wrong field or count")
    cleared = {row["token"] for row in hits} - {plan[row["path"]]["token"] for row in unread}
    previous = (EVIDENCE / "s3-09-wallachia-returned-field-review.json").read_bytes()
    require(hashlib.sha256(previous).hexdigest() == "929a494d81166fe4d4159bc6eae4d151f82e60f2f8e059f3d360f94c31ddfd15",
            "previous review hash")
    prior = json.loads(previous)
    native = sorted(prior["inferredPandaLinks"].get(t, {}).get("nativeSeries", t) for t in cleared)
    require(set(native) <= set(prior["provisionalReadySeries"]), "unexpected meeting")
    return {"confirmedFiles": len(hits), "releasedMeetings": native,
            "provisionalReady": prior["afterProvisionalHolds"] + len(native), "required": prior["required"],
            "denominator": prior["denominator"], "globalInventoryComplete": False, "registered": False}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: wallachia_receipt_review.py wallachia-receipts-result.json")
    print(json.dumps(review(json.loads(Path(sys.argv[1]).read_bytes())), indent=2))
