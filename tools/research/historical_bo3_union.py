"""Reproduce the 2020–24 ceiling from immutable, outcome-free meeting inventories."""
import argparse
from hashlib import sha256
import json
from pathlib import Path


PRIVATE = Path(".tools")
PINS = {
    "s3-09-pc2-historical-panel-503-r1.json": "43a492f14e1a4d70c536db482a37492ee1948a68d1d796d25e18e9e71aaadf76",
    "s3-09-pc2-tier1-2023-r1.json": "c2c9334a60e9acfe7eb415fbe1a5875b70155a7726523b74c0f1b6c81e508ac5",
    "s3-09-pc2-yerevan-disclosure-r1.json": "e05b303790c65b97f68e67424ac244e670657407d684c5e2835dde866a374a0a",
    "s3-09-pc2-annual2024-final-r1.json": "f98daccd58ad8200dd3b5bcfa7ac75c79fd26357e994f71df0f34a370b49f7f3",
    "union-through-2024-ledger-delta.json": "991d03dc887a7ca7e9215730aba5641b505b2104959d3ef95c7b4182ea97bc1c",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def pinned(path, digest):
    data = path.read_bytes()
    require(sha256(data).hexdigest() == digest, f"Source changed: {path.name}")
    return json.loads(data)


def insert(index, key, value):
    require(key not in index, f"Repeated ID: {key}")
    index[key] = value


def summarize(rows):
    n = len(rows)
    maximum = sum(r["possible"] for r in rows)
    required = (4 * n + 4) // 5
    return dict(meetings=n, editions=len({r["edition"] for r in rows}), maximum=maximum,
                required=required, fixedPanelGap=max(0, required - maximum),
                minimumAdditionalIfAllEligible=max(0, 4 * n - 5 * maximum),
                technical=sum(r["technical"] for r in rows),
                openBindings=sum(bool(r["bindingIssue"]) for r in rows),
                openBindingsWithinMaximum=sum(bool(r["bindingIssue"]) and r["possible"] for r in rows))


def review():
    panel, annual23, yerevan, annual24, delta = [pinned(PRIVATE / name, digest) for name, digest in PINS.items()]
    inputs = dict(PINS)
    rows = {}

    def add(year, edition, mid, possible, basis, technical=False, issue=None):
        require(not technical or not possible, f"Technical meeting counted: {mid}")
        insert(rows, mid, dict(year=year, edition=edition["edition"], leagueId=edition["leagueId"],
                               meetingId=mid, possible=possible, basis=basis, technical=technical, bindingIssue=issue))

    schedule = {}
    for year, suffix in [(2020, "calendar-review"), (2021, "calendar-review"), (2022, "review"), (2023, "schedule")]:
        name = f"s3-09-bo3-{year}-{suffix}.json"
        inputs[name] = panel["inputs"][name]
        for e in pinned(Path("docs/evidence") / name, inputs[name])["editions"]:
            for r in e.get("matches", e.get("meetings", [])):
                technical = "technical" in (r.get("status"), r.get("scheduleStatus"))
                insert(schedule, r["meetingId"], (year, e["edition"], e["leagueId"], technical))

    for e in panel["editions"]:
        for r in e["rows"]:
            mid = r["meetingId"]
            year, edition, league, technical = schedule[mid]
            require((year, edition, league) == (e["year"], e["edition"], e["leagueId"]), f"Panel edition changed: {mid}")
            add(year, e, mid, r["previouslyPossible"] and not r["exclusions"],
                {"panel503": r["exclusions"], "previouslyPossible": r["previouslyPossible"]}, technical,
                "no_series_in_panel" if not technical and not r["seriesId"] else None)
    require(rows.keys() == schedule.keys(), "Panel and schedule differ")
    prior23 = {mid for mid, r in rows.items() if r["year"] == 2023}
    seen23, overlap = {}, set()
    y = {r["meetingId"]: r for r in yerevan["rows"]}
    require(len(y) == len(yerevan["rows"]), "Repeated Yerevan meeting")
    for e in annual23["editions"]:
        ids = e["bo3Ids"]
        details = {r["meetingId"]: r for r in e["review"].get("meetings", [])}
        if not e["previouslyInEight"]:
            require(set(ids) == details.keys(), "Additional edition has incomplete review")
        if e["edition"] == yerevan["edition"]:
            require(set(ids) == y.keys() and e["leagueId"] == yerevan["leagueId"], "Yerevan edition mismatch")
        for mid in ids:
            insert(seen23, mid, e["edition"])
            if e["previouslyInEight"]:
                old = rows[mid]
                require(mid in prior23 and (old["edition"], old["leagueId"]) == (e["edition"], e["leagueId"]),
                        f"Unexpected archived meeting: {mid}")
                overlap.add(mid)
            elif mid in y:
                require(y[mid]["possibleWinningSides"] == 1, f"Unproven bracket exclusion: {mid}")
                add(2023, e, mid, False, "yerevan_bracket", issue="unresolved_native" if not y[mid]["seriesId"] else None)
            else:
                require(details[mid]["status"] == "previously_seen", f"Unclassified additional meeting: {mid}")
                add(2023, e, mid, False, "previously_seen")
    require(overlap == prior23, "Archived 2023 cohort missing from annual schedule")

    issues24 = {}
    for suffix in ["snow24", "dubai24"]:
        name = f"s3-09-pc2-{suffix}-r1.json"
        inputs[name] = annual24["inputs"][name]
        source = pinned(PRIVATE / name, inputs[name])
        if suffix == "snow24":
            for r in source["rows"]:
                if r["format"] == 3 and any(len(s["candidates"]) != 1 for s in r["slots"]):
                    issues24[r["meetingId"]] = "unresolved_slots"
        elif source["otherMap"]["slot"] is None:
            issues24[source["meetingId"]] = "unresolved_slots"
    for r in annual24["rows"]:
        status = r["status"]
        require(status in {"technical", "unresolved", "exposed"}, "Unknown 2024 status")
        mid = r["meetingId"]
        add(2024, r, mid, status == "unresolved", {"annual2024": status, "source": r["source"]},
            status == "technical", issues24.get(mid))
    require(all(mid in rows and rows[mid]["year"] == 2024 for mid in issues24), "Unmatched native slot review")

    # The only registry addition since the baseline is already covered by Yerevan.
    audiences = {"pandaScoreMeetingIds": set(y), "mapIds": {m for r in y.values() for m in r["mapIds"]},
                 "openDotaSeriesIds": {r["seriesId"] for r in y.values() if r["seriesId"]}}
    require(delta["previousRevisions"] == len(panel["registryRevisions"]) and len(delta["newRevisions"]) == 1
            and not set(delta["newRevisions"]).intersection(panel["registryRevisions"]),
            "Registry baseline mismatch")
    require(delta["added"].keys() == audiences.keys(), "Unknown registry namespace")
    for kind, ids in delta["added"].items():
        require(set(ids) <= audiences[kind], f"Unreviewed registry delta: {kind}")
    potential = [r for e in panel["editions"] for r in e["rows"] if rows[r["meetingId"]]["possible"]]
    changed = delta["added"]
    require(not any(r["seriesId"] in changed["openDotaSeriesIds"] or set(r["mapIds"]).intersection(changed["mapIds"])
                    for r in potential), "Registry delta intersects a remaining panel candidate")
    ordered = sorted(rows.values(), key=lambda r: (r["year"], int(r["meetingId"])))
    return dict(format="s3-09-historical-bo3-union-v1", inputs=inputs, registryDelta=delta,
                overlap2023=len(overlap), years={year: summarize([r for r in ordered if r["year"] == year])
                for year in sorted({r["year"] for r in ordered})}, total=summarize(ordered), rows=ordered,
                independentlyAdmitted=0, registrationPerformed=False)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    report = review()
    with args.output.open("xb") as file:
        file.write((json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode())
