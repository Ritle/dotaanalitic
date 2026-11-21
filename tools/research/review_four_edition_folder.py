"""Validate a four-edition scanner return and compare file hashes with this PC."""
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import sys

from four_edition_archive import E, targets

ID_FIELDS = ("maps", "openDotaSeries", "pandaScoreMeetings")


def validated(path, ids):
    raw = path.read_bytes()
    data = json.loads(raw)
    digest = hashlib.sha256(json.dumps(ids,sort_keys=True,separators=(",",":")).encode()).hexdigest()
    if (data["format"] != "four-edition-bo3-folder-and-dumps-v1" or data["manifestSha256"] != digest
            or data["globalInventoryComplete"] is not False or data["counts"]["textFiles"] < len(data["hits"])):
        raise ValueError("invalid four-edition return")
    for rows in (data["hits"],data["archiveInventory"]):
        if len({h["path"] for h in rows}) != len(rows):
            raise ValueError("duplicate path")
        for h in rows:
            if not re.fullmatch("[0-9a-f]{64}",h["sha256"]):
                raise ValueError("invalid file hash")
    for h in data["hits"]:
        if any(not set(h[k]).issubset(ids[k]) for k in ID_FIELDS):
            raise ValueError("unknown ID")
    containers = set(data["archivesForReview"])
    if containers != {h["path"] for h in data["archiveInventory"]} | {h["path"] for h in data["unread"] if h["path"] in containers}:
        raise ValueError("missing archive")
    for h in data["archiveInventory"]:
        if h["path"].lower().endswith(".dump") and h["sha256"] not in data["dumpProfiles"]:
            if not any(f["path"] == h["path"] for f in data["unread"]):
                raise ValueError("missing dump profile")
    return hashlib.sha256(raw).hexdigest(),data


def review(path, local=None):
    ids = targets()
    digest,data = validated(path,ids)
    known = set()
    if local:
        _,reference = validated(local,ids)
        known = {h["sha256"] for h in reference["hits"]+reference["archiveInventory"]}
    return {"format":"four-edition-folder-review-v1","returnSha256":digest,"manifestSha256":data["manifestSha256"],
            "textFiles":data["counts"]["textFiles"],"matchingText":len(data["hits"]),
            "numbersInText":sum(any(h[k] for k in ID_FIELDS) for h in data["hits"]),
            "containers":len(data["archivesForReview"]), "unread":len(data["unread"]),
            "unreadReasons":dict(Counter(h["reason"] for h in data["unread"])),
            "dumpProfiles":data["dumpProfiles"],"matchesWithLocalBytes":sum(h["sha256"] in known for h in data["hits"]),
            "archivesWithLocalBytes":sum(h["sha256"] in known for h in data["archiveInventory"]),
            "oldPcCompared":local is not None,"registered":False,"targetSeriesScored":0}


if __name__=="__main__":
    args = sys.argv[1:]
    if len(args) not in (1,2):
        sys.exit("review_four_edition_folder.py <report.json> [local-report.json]")
    print(json.dumps(review(*map(Path,args)),indent=2))
