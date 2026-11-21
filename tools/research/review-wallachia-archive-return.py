"""Replay the returned archive inventory and select BO3 inputs before outcome access."""
import hashlib
import json
import subprocess

from wallachia_archive_local import E, ROOT, compare
from wallachia_receipt_review import review as review_receipts

COMMIT = "32b0b55c5da988dc06a5fa5593688d0542e4cc88"
REPORT_SHA = "864f810c9cf12873a75a282244ffc74152cf22f2d303f5f4851462eaa813bfff"
ATLAS_SHA = "73fc416df0164923607751cb759f4ae81deb5f6550bf25be59c86de3b747e41d"
ATLAS_URL = "https://raw.githubusercontent.com/networkx/networkx/networkx-3.4.2/networkx/generators/atlas.dat.gz"


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def checked(raw, sha):
    require(hashlib.sha256(raw).hexdigest() == sha, "source hash mismatch")
    return json.loads(raw)


def transferred(commit, name, sha):
    raw = subprocess.check_output(["git", "show", commit + ":docs/evidence/" + name], cwd=ROOT)
    return checked(raw, sha)


def run():
    source = transferred(COMMIT, "wallachia-archives-result.json", REPORT_SHA)
    local = checked((E / "s3-09-wallachia-archive-counterparts.json").read_bytes(),
                    "3bb206ef04a6452db3d16624765a3b73c130ad50b61162821e5a7e756bdcbe1a")
    result = compare(source, local)
    paths = {row["path"]: row for row in source["hits"]}
    dumps = {p for p in paths if p.endswith(".dump")}
    empty = {p for p in dumps if paths[p]["bytes"] == 0 and paths[p]["sha256"] == hashlib.sha256(b"").hexdigest()}
    require(set(result["unread"]) == empty and len(empty) == 1, "unexplained read failure")
    profiles = source["dumpProfiles"]
    require({paths[p]["sha256"] for p in dumps-empty} == set(profiles), "incomplete dump profiles")

    # A season name can identify a league catalogue entry. Retain its context separately.
    known = {k for profile in local["dumpProfiles"].values() for k in profile["matches"]}
    for profile in profiles.values():
        require(profile["copyTables"] > 0 and profile["screenedRows"] >= 0, "incomplete public tables")
        for key, count in profile["matches"].items():
            token, table, kind = key.split("/")
            require(key in known and type(count) is int and count > 0, "new archive match")
            if token.startswith("season-"):
                require(kind == "name" and table in {"leagues", "provider_reference_snapshots", "v1_retest_model_artifacts"},
                        "unresolved edition name")
            else:
                require(kind in {"timestamp_fraction", "hex64"}, "unresolved historical number")

    nd = set(result["otherArchivePaths"])-dumps
    atlas = ".tools/pdf-read-deps/networkx/generators/atlas.dat.gz"
    fixture = ".tools/s309-wallachia-old-pc/synthetic-fixture/unread.zip"
    require(nd == {atlas, fixture}, "unaccounted non-dump archives")
    require(paths[atlas]["sha256"] == ATLAS_SHA and paths[atlas]["bytes"] == 8887, "NetworkX reference mismatch")
    require(paths[fixture]["bytes"] == 9 and paths[fixture]["sha256"] == hashlib.sha256(b"synthetic").hexdigest(),
            "unknown fixture")

    receipts = review_receipts(transferred("7123ec56a23e20876d7d51a62d2f543299b3b178", "wallachia-receipts-result.json",
                                           "9f342fda657999a92f0aaf071ea03290168d8c21d324df124186de719b16d64c"))
    fields = checked((E / "s3-09-wallachia-returned-field-review.json").read_bytes(),
                     "929a494d81166fe4d4159bc6eae4d151f82e60f2f8e059f3d360f94c31ddfd15")
    held = set(fields["provisionalReadySeries"])-set(receipts["releasedMeetings"])
    elo = checked((E / "s3-09-wallachia-profile-elo.json").read_bytes(),
                  "e71559718585653f53b114662212398a46ee09cac96ddbdf3738486038aec610")
    editions = {}
    all_ids = set()
    for group in elo["summary"]:
        eid = group["edition"]
        ids = sorted(r["seriesId"] for r in elo["replay"] if r["edition"] == eid and r["status"] == "ready"
                     and not r["membershipHeld"] and r["seriesId"] not in held)
        require(len(set(ids)) == len(ids) and all_ids.isdisjoint(ids), "duplicate series")
        all_ids.update(ids)
        editions[eid] = {"denominator": group["valveNodes"], "included": len(ids), "seriesIds": ids}
    require(len(all_ids) == receipts["provisionalReady"] and
            sum(g["denominator"] for g in editions.values()) == receipts["denominator"], "cohort mismatch")
    return {"format": "wallachia-archive-return-and-cohort-v1", "commit": COMMIT, "reportSha256": REPORT_SHA,
            "inventoriedPaths": len(paths), "matchedLocal": len(result["shaMatchedLocal"]), "dumpFiles": len(dumps),
            "nonemptyDumpProfiles": len(profiles), "newDumpProfiles": len(result["newDumpProfilesForReview"]),
            "emptyDump": sorted(empty), "archiveMatchContexts": sorted(known),
            "atlasReference": {"url": ATLAS_URL, "sha256": ATLAS_SHA}, "fixtureBytes": "synthetic",
            "heldReadySeries": sorted(held), "editions": editions, "included": len(all_ids),
            "denominator": receipts["denominator"], "required": receipts["required"],
            "listedArchivesAccountedFor": True, "globalInventoryComplete": False, "registered": False, "targetSeriesScored": 0}


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
