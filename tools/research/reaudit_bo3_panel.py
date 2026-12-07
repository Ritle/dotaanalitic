"""Reproduce the 503-meeting historical ceiling using only identities and prior decisions."""
import argparse
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path


EVIDENCE = Path("docs/evidence")
PRIVATE = Path(".tools")
SCHEDULES = {
    2020: ("2020-calendar-review", 178, 132),
    2021: ("2021-calendar-review", 94, 73),
    2022: ("2022-review", 75, 52),
    2023: ("2023-schedule", 156, 124),
}
FORCED = {"ELIMINATION_BEFORE_KNOWN_FINAL", "ONLY_ONE_PARTICIPANT_IN_KNOWN_FINAL"}


def baseline(year, row, ani, placement_2023):
    meeting = row["meetingId"]
    if year == 2020:
        return not row["registered"] and not row.get("disclosure") and row["scheduleStatus"] != "technical"
    if year == 2021:
        return not (row["registered"] or row["direct"] or meeting in ani)
    if year == 2022:
        return row["status"] == "schedule_bound" and row["disclosure"] not in FORCED
    return row["status"] == "matched_candidate" and meeting not in placement_2023


def native_id(row):
    if row.get("seriesId"):
        return row["seriesId"]
    if row.get("parallelBinding"):
        return row["parallelBinding"]["seriesId"]
    if row.get("status") in {"matched_candidate", "previously_seen"} and len(row["candidates"]) == 1:
        return row["candidates"][0]
    return None


def summarize(rows):
    prior = sum(row["previouslyPossible"] for row in rows)
    remaining = sum(row["previouslyPossible"] and not row["exclusions"] for row in rows)
    return {"denominator": len(rows), "previousMaximum": prior, "removedOnce": prior - remaining,
            "remainingMaximum": remaining}


def review(ledger_file):
    inputs = {}

    def read(path, logical_name=None):
        path = Path(path)
        raw = path.read_bytes()
        inputs[logical_name or path.name] = sha256(raw).hexdigest()
        return json.loads(raw)

    snapshot = read(ledger_file, "pc2-panel-503-ledger-r1.json")
    ledger = {k: set(v) for k, v in snapshot["inventory"].items()}
    ani = {r["meetingId"] for r in read(EVIDENCE / "s3-09-bo3-animajor-disclosures.json")["matches"]}
    tier = read(PRIVATE / "panel503-s3-09-liquipedia-tier-list-crosscheck.json")
    history = read(PRIVATE / "panel503-s3-09-bo3-earlier-elo-input.json")
    placement = {r["panda"] for r in tier["disclosedMatches"]}
    maps = defaultdict(set)
    for source in (tier, history):
        for r in source["metadata"]["rows"]:
            maps[str(r["leagueid"]), str(r["series_id"])].add(str(r["match_id"]))

    archived = defaultdict(set)
    bindings = {}
    latest = read(PRIVATE / "s3-09-pc2-2021-reaudit-r1.json")
    for e in latest["editions"]:
        for r in e["rows"]:
            key = (e["leagueId"], r["meetingId"])
            bindings[key] = r
            if r["excluded"]:
                archived[key].add("2021_review")
    seven = read(EVIDENCE / "s3-09-pc1-seven-archives-20261207.json")
    for e in seven["editions"]:
        routes = e["projection"]["routes"] or {"meetings": {}}
        for mid in set(routes["meetings"]) | set(e["newWinnerFieldHits"]):
            archived[e["editionId"], mid].add("seven_archives")
    ti = read(EVIDENCE / "s3-09-pc1-ti2022-bo3-disclosure-20261207.json")
    for r in ti["rows"]:
        archived["14268", r["meetingId"]].add("ti2022_archived_results")
    older = read(PRIVATE / "pc1-bo3-exposure-capacity-r1.json")
    for r in older["rows"]:
        if r["status"] == "exposed":
            archived[r["editionId"], r["meetingId"]].add("pc1_exposure_review")

    editions, years, all_rows = [], {}, []
    seen_meetings, seen_native, seen_maps, seen_keys = set(), set(), set(), set()
    for year, (suffix, expected_denominator, expected_baseline) in SCHEDULES.items():
        annual = read(EVIDENCE / f"s3-09-bo3-{suffix}.json")
        year_rows = []
        for edition in annual["editions"]:
            league = edition["leagueId"]
            rows = []
            for r in edition["meetings" if year == 2023 else "matches"]:
                mid = r["meetingId"]
                key = (league, mid)
                bound = bindings[key] if year == 2021 else r
                sid = native_id(bound)
                mids = set(bound.get("mapIds", []))
                if year >= 2022 and sid:
                    mids = maps[league, sid]
                    if len(mids) not in (2, 3) or (r.get("firstMap") and r["firstMap"] not in mids):
                        raise ValueError(f"Incomplete or conflicting map binding for {mid}")
                if mid in seen_meetings or (sid and sid in seen_native) or mids & seen_maps:
                    raise ValueError(f"Duplicate meeting, series or map binding for {mid}")
                seen_meetings.add(mid)
                seen_keys.add(key)
                if sid:
                    seen_native.add(sid)
                seen_maps.update(mids)
                reasons = set(archived.get(key, ()))
                if mid in ledger["pandaScoreMeetingIds"]:
                    reasons.add("ledger_meeting")
                if sid in ledger["openDotaSeriesIds"]:
                    reasons.add("ledger_series")
                if mids & ledger["mapIds"]:
                    reasons.add("ledger_map")
                rows.append({"meetingId": mid, "seriesId": sid, "mapIds": sorted(mids),
                             "previouslyPossible": baseline(year, r, ani, placement),
                             "exclusions": sorted(reasons)})
            editions.append({"year": year, "edition": edition["edition"], "leagueId": league,
                             "name": edition["name"], **summarize(rows), "rows": rows})
            year_rows.extend(rows)
        years[year] = summarize(year_rows)
        if (len(year_rows), years[year]["previousMaximum"]) != (expected_denominator, expected_baseline):
            raise ValueError(f"Could not reproduce the original {year} panel")
        all_rows.extend(year_rows)
    if len(editions) != 24 or archived.keys() - seen_keys or bindings.keys() - seen_keys:
        raise ValueError("Unreconciled edition or archived meeting")
    total = summarize(all_rows)
    n, maximum = total["denominator"], total["remainingMaximum"]
    return {"format": "historical-bo3-panel-ceiling-v1", "inputs": inputs,
            "registryObservedAt": snapshot["observedAt"], "registryRevisions": snapshot["revisions"],
            "editions": editions, "years": years, "total": total, "required": (4*n+4)//5,
            "minimumAdditionalIfAllEligible": max(0, 4*n-5*maximum),
            "independentlyAdmitted": 0, "registrationPerformed": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    report = review(args.ledger)
    with args.output.open("xb") as target:
        target.write((json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode())
    print(json.dumps({"years": report["years"], "total": report["total"]}))
