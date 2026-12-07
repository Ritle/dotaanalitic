"""Reconcile the archived 2021 BO3 decisions without printing winners or bracket paths."""
import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

from bo3_archive_routes import projected_routes


PINS = {
    ".tools/pc2-2021-calendar-input.json": "2b7ac346f16ae345a89c4cdeeb6ad16cdc2ca141f62522ffb3a08487e1c429a9",
    ".tools/tier-calendar-registry-current.json": "a8f11ff1823534c44dcfd0fff7d2bf17f2d759262c635d458105c9023aecc94c",
    "docs/evidence/s3-09-bo3-2021-calendar-review.json": "fe8487e36476a09b6f78661798b594471ae1dea3767687de7168b39239e7a45a",
    "docs/evidence/s3-09-summer-2021-bracket-review.json": "3f6815b87898d916622ad32fc1d7c93e36b3e414f899021cb1987442b39a49b8",
    "docs/evidence/s3-09-bo3-animajor-disclosures.json": "65454dab678721d272f5cf70555725c5675883b04e16068572d8f1483037b402",
    "docs/evidence/s3-09-singapore-2021-fragment.json": "06b9b5c1d35cae620863064aa5f0561d30941c08af2440f9a97817eed0b5270d",
    "docs/evidence/s3-09-pc1-seven-archives-20261207.json": "58fe04e8d32ee1e014e34cf39abf2334bb5dbf39232051483f9f76a5b7a32609",
}

# Title and dates only, from the 2021 section between 2022 and 2020.
CALENDAR = {
    "3408": ["ONE Esports Singapore Major 2021", "2021-03-27", "2021-04-04"],
    "3628": ["WePlay AniMajor", "2021-06-02", "2021-06-13"],
    "3697": ["ESL One Summer 2021", "2021-06-16", "2021-06-20"],
    "3851": ["ESL One Fall 2021", "2021-08-21", "2021-08-29"],
    "3906": ["OGA Dota PIT Invitational", "2021-09-06", "2021-09-10"],
    "4012": ["The International 2021", "2021-10-07", "2021-10-17"],
}


def load(path):
    data = Path(path).read_bytes()
    if hashlib.sha256(data).hexdigest() != PINS[path]:
        raise ValueError(f"Digest mismatch: {path}")
    return json.loads(data)


def audit():
    history = load(".tools/pc2-2021-calendar-input.json")
    snapshot = load(".tools/tier-calendar-registry-current.json")
    calendar = load("docs/evidence/s3-09-bo3-2021-calendar-review.json")
    summer = load("docs/evidence/s3-09-summer-2021-bracket-review.json")
    ani = load("docs/evidence/s3-09-bo3-animajor-disclosures.json")
    sg = load("docs/evidence/s3-09-singapore-2021-fragment.json")
    seven = load("docs/evidence/s3-09-pc1-seven-archives-20261207.json")
    if not set(calendar["registryRevisions"]).issubset(snapshot["revisions"]):
        raise ValueError("Missing prior registry revision")
    if sorted(CALENDAR) != sorted(e["edition"] for e in calendar["editions"]):
        raise ValueError("Calendar coverage changed")
    inventory = {key: set(ids) for key, ids in snapshot["inventory"].items()}
    summer_rows = {r["meetingId"]: r for r in summer["records"]}
    previous_disclosures = {r["meetingId"] for r in ani["matches"]}
    sg_routes = next(e for e in seven["editions"] if e["editionId"] == "12906")["projection"]["routes"]["meetings"]
    previous_disclosures.update(sg_routes)
    editions = []
    for ed in calendar["editions"]:
        league = ed["leagueId"]
        source = next(e for e in history["editions"] if e["leagueId"] == league)
        catalog = source["cat"]
        _, start, end = CALENDAR[ed["edition"]]
        # Provider UTC timestamps can fall on the preceding evening.
        provider_start = datetime.fromisoformat(catalog["begin"].replace("Z", "+00:00"))
        start_midnight = datetime.fromisoformat(start).replace(tzinfo=timezone.utc)
        if (str(catalog["id"]) != ed["edition"] or abs((provider_start-start_midnight).total_seconds()) >= 86400
                or catalog["end"][:10] != end):
            raise ValueError(f"Edition or dates disagree with calendar: {league}")
        native = source["native"]
        candidates = {m["seriesId"]: m for m in ed["matches"] if m["membership"] == "verified_node"}
        paths = projected_routes(league, native["grid"], candidates, native["nodes"], history["maps"]["rows"])
        if league == "12906" and not set(sg_routes).issubset(paths):
            raise ValueError("Previously proven Singapore routes lost")
        rows = []
        for m in ed["matches"]:
            mid = m["meetingId"]
            binding = summer_rows[mid] if league == "13228" else m
            sid, maps = binding["seriesId"], binding["mapIds"]
            membership = binding.get("nativeMembership", m["membership"])
            hit = (mid in inventory["pandaScoreMeetingIds"] or sid in inventory["openDotaSeriesIds"] or
                   bool(inventory["mapIds"].intersection(maps)))
            known = hit or m["direct"] or m["registered"] or mid in previous_disclosures
            inferred = mid in paths
            rows.append({"meetingId": mid, "seriesId": sid, "mapIds": maps, "membership": membership,
                         "knownBeforeRouteCheck": known, "snapshotIdHit": hit, "archivedRoute": inferred,
                         "placementHold": m["placementReview"], "excluded": known or inferred})
        ids = {r["meetingId"] for r in rows}
        if len(ids) != len(rows) or len(ids) != sum(s["finishedBo3"] for s in ed["stages"]):
            raise ValueError(f"BO3 schedule does not reconcile: {league}")
        if league == "13228" and ids != set(summer_rows):
            raise ValueError("Summer transfer omits or duplicates a meeting")
        editions.append({"calendar": CALENDAR[ed["edition"]], "leagueId": league, "edition": ed["edition"],
                         "listed": ed["listed"], "played": len(rows),
                         "snapshotIdHits": sum(r["snapshotIdHit"] for r in rows),
                         "newRouteExclusions": sum(r["archivedRoute"] and not r["knownBeforeRouteCheck"] for r in rows),
                         "withoutProvenDisclosure": sum(not r["excluded"] for r in rows),
                         "withoutProvenDisclosureAndVerifiedNode": sum(not r["excluded"] and r["membership"] == "verified_node" for r in rows),
                         "rows": rows})
    # Singapore's remaining fragment has no complete node. A partial candidate must not be used as a binding.
    fragment = sg["records"][0]
    assert not any(option["matchesFullNode"] for option in fragment["options"])
    row = next(r for e in editions if e["leagueId"] == "12906" for r in e["rows"] if r["meetingId"] == fragment["meetingId"])
    assert row["membership"] == "unresolved" and not row["mapIds"]
    return {"format": "bo3-pc2-2021-calendar-reaudit-v1", "inputs": PINS,
            "source": "https://liquipedia.net/dota2/Tier_1_Tournaments", "editions": editions,
            "registryRevisions": snapshot["revisions"], "registryObservedAt": snapshot["observedAt"],
            "newEditions": [], "independentlyAdmitted": 0, "registrationPerformed": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    report = audit()
    data = (json.dumps(report, indent=2, ensure_ascii=False) + "\n").encode()
    with args.output.open("xb") as target:
        target.write(data)
    for e in report["editions"]:
        print(e["edition"], e["played"], e["snapshotIdHits"], e["newRouteExclusions"],
              e["withoutProvenDisclosure"], e["withoutProvenDisclosureAndVerifiedNode"])
    print(hashlib.sha256(data).hexdigest())
