"""Join the signed-off scanner inputs to the earlier, byte-bound source projections."""
import hashlib
import json
from pathlib import Path
import subprocess
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / "docs/evidence"
TRANSFER = "17a03214abd2067d08f9d8f07b904039442714cb"
SOURCE_SHA = "c803460d1089ddaed9624d67e6b91eb5931e8737352b6568ac5d02117541756f"
LEDGER_SHA = "ddffc46af97c411bba20e5d3c407a30584f8be076e8511f866df3eb73173c9e3"


def checked(raw, digest):
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Source digest mismatch")
    return json.loads(raw)


def review():
    incoming = subprocess.check_output(["git", "show", TRANSFER + ":docs/evidence/wallachia-folder-result.json"], cwd=ROOT)
    report = checked(incoming, SOURCE_SHA)
    ledger = checked((ROOT / ".tools/s304-series-reconciliation-r1.json").read_bytes(), LEDGER_SHA)
    with ZipFile(EVIDENCE / "s3-09-wallachia-old-pc.zip") as z:
        targets = checked(z.read("wallachia-archive-targets.json"), report["manifestSha256"])
    maps = set(targets["maps"])
    keys = {(provider, n) for provider, field in [("opendota", "openDotaSeries"), ("pandascore", "pandaScoreMeetings")]
            for n in targets[field]}
    projections = {}
    for source in ledger["result"]["input"]["sources"]:
        projections.setdefault((source.get("filePath", source["path"]), source["sha256"]), []).append(source)
    verified = []
    for hit in report["hits"]:
        path = hit["path"].removeprefix("dotaanalitic/")
        bound = projections.get((path, hit["sha256"]), [])
        if not bound:
            continue
        rows = [row for source in bound for row in source["rows"]]
        ids = {row["matchId"] for row in rows}
        native = {tuple(json.loads(k)) for source in bound for k in source["standaloneSeriesKeys"]}
        native.update(tuple(json.loads(row["seriesKey"])) for row in rows if row["seriesKey"])
        verified.append({"path": path, "sha256": hit["sha256"], "projections": len(bound), "projectedRows": len(rows),
                         "uniqueMaps": len(ids), "nativeMapMatches": sorted(maps & ids),
                         "nativeSeriesMatches": sorted(keys & native)})
    return {"format": "wallachia-old-pc-native-review-v1", "transferCommit": TRANSFER, "scannerReportSha256": SOURCE_SHA,
            "ledgerSha256": LEDGER_SHA, "verified": verified, "uniqueSourceFiles": len(verified),
            "projectedRows": sum(r["projectedRows"] for r in verified),
            "globalInventoryComplete": False, "targetSeriesScored": 0}


if __name__ == "__main__":
    print(json.dumps(review(), indent=2))
