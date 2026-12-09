"""Bound independent BO3 capacity across whole historical editions. Metadata only."""
import argparse
from datetime import datetime
from fractions import Fraction
from itertools import chain
import json
from pathlib import Path

from historical_bo3_union import pinned, require


DIR = Path(".tools")
DOC = Path("docs/evidence")
AUDIT = DIR / "epl-monitor-preparation"
PINS = {
    "union": (DIR / "s3-09-pc2-historical-union-2020-2024-r1.json", "c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593"),
    "panel": (DIR / "s3-09-pc2-historical-panel-503-r1.json", "43a492f14e1a4d70c536db482a37492ee1948a68d1d796d25e18e9e71aaadf76"),
    "pc1": (DIR / "pc1-bo3-exposure-capacity-r1.json", "9668b68cb4b59ac5d3a2099ec89d2bdc301c5e369aaf1fe50e2c1c2e1dff06f6"),
    "fall": (DIR / "s3-09-pc2-fall21-disclosure-r1.json", "060af588051d9769aba2dc403ba43eb49acdf0df965907e8242a6bde27dab589"),
    "recent": (DOC / "s3-09-bo3-2025-meeting-exposure.json", "15283f91d4f5762c8b9b0d0ade9aa7a9f173bae7909483d1cdb7b12d4089a3bd"),
    "tiers": (DOC / "s3-09-pc2-tier-calendar-index-20261207.json", "4e274b807470d3c12664c6f97fa9fd28909e2652700686eac142a92684768e3f"),
    "audit": (AUDIT / "pc1-bo3-20261210-id-screen.json", "88e451f25a323f23b2be3384aeddc678cddfb0625ba869b762218772fcee19a7"),
    "inventory": (AUDIT / "pc1-bo3-20261210-id-inventory.json", "48db21a64a226094bd1fced28d3a3af919c0fcf6578a9f147977ea0fe5414663"),
    "policy": (DOC / "s3-09-direct-elo-bo3-spec.json", "2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f"),
}
NAMESPACES = ("mapIds", "openDotaSeriesIds", "pandaScoreMeetingIds")


def threshold(den, minimum, ratio):
    return max(minimum, (den * ratio.numerator + ratio.denominator - 1) // ratio.denominator)


def evaluate_combinations(editions, minimum, min_editions, ratio, skip=()):
    """Keep the smallest denominator for each exact (upper, with IDs, capped edition count)."""
    available = sorted((e for e in editions if e["leagueId"] not in skip), key=lambda e: int(e["leagueId"]))
    states = {(0, 0, 0): (0, ())}
    for e in available:
        bound, linked, played = (e[k] for k in ("upper", "linked", "played"))
        require(0 <= linked <= bound <= played and played > 0, "Invalid edition counts")
        for (u, n, k), (den, retained) in list(states.items()):
            key = (u + bound, n + linked, min(min_editions, k + 1))
            proposed = (den + played, retained + (e["leagueId"],))
            if key not in states or proposed < states[key]:
                states[key] = proposed

    upper = linked = repair = None
    for (u, n, k), (den, kept) in states.items():
        if k != min_editions:
            continue
        required = threshold(den, minimum, ratio)
        coverage_only = threshold(den, 0, ratio)
        record = {"leagueIds": kept, "played": den, "upper": u, "linked": n, "required": required}
        if u >= coverage_only:
            rank = (-u, den, -n, kept)
            if upper is None or rank < upper[0]:
                upper = (rank, record)
        if n >= coverage_only:
            rank = (-n, den, -u, kept)
            if linked is None or rank < linked[0]:
                linked = (rank, record)
        if u >= required:
            missing = max(0, required - n)
            rank = (missing, den, -n, kept)
            if repair is None or rank < repair[0]:
                repair = (rank, {**record, "minimumMoreLinked": missing})
    return {"bestUpperAtCoverage": upper[1] if upper else None,
            "bestLinkedAtCoverage": linked[1] if linked else None,
            "leastAdditionalLinks": repair[1] if repair else None}


def exact_id(value):
    return isinstance(value, str) and value.isascii() and value.isdecimal() and not value.startswith("0") and len(value) <= 19


def has_link(row):
    return bool(row and exact_id(row["seriesId"]) and 2 <= len(row["mapIds"]) <= 3
                and len(set(row["mapIds"])) == len(row["mapIds"]) and all(map(exact_id, row["mapIds"])))


def overlaps(meeting, native, inv):
    return meeting in inv["pandaScoreMeetingIds"] or bool(native and (
        native["seriesId"] in inv["openDotaSeriesIds"] or not inv["mapIds"].isdisjoint(native["mapIds"])))


def complete_recent(page, edition, cutoff):
    require(page["total"] == len(page["rows"]) == edition["listed"]
            and page["sources"] == edition["scheduleSources"], "Incomplete 2025 schedule")
    stages = {s["id"]: s["finishedBo3"] for s in edition["stages"]}
    counts = dict.fromkeys(stages, 0)
    result = set()
    parse = lambda value: datetime.fromisoformat(value.replace("Z", "+00:00"))
    end_limit = parse(cutoff)
    for r in page["rows"]:
        require(r["stage"] in stages, "Unrecognized stage in complete schedule")
        if r["format"] != 3 or r["status"] != "finished":
            continue
        require(r["forfeit"] is False and parse(r["beginAt"]) < parse(r["endAt"]) < end_limit, "Unverified recent denominator")
        require(str(r["id"]) not in result, "Duplicate series meeting in schedule")
        result.add(str(r["id"]))
        counts[r["stage"]] += 1
    require(counts == stages and len(result) == edition["finishedBo3"], "Unexpected schedule totals")
    return result


def unique_index(rows, key):
    index = {x[key]: x for x in rows}
    require(len(index) == len(rows) and all(map(exact_id, index)), f"Invalid or duplicate {key}")
    return index


def build():
    D = {k: pinned(*v) for k, v in PINS.items()}
    policy = D["policy"]["evaluation"]
    scope = D["policy"]["scope"]
    ratio = Fraction(str(policy["minimumCoverage"]))
    counts_args = (policy["minimumSeriesPerFormat"], policy["minimumEventsPerFormat"], ratio)
    union = unique_index(D["union"]["rows"], "meetingId")
    require(len(union) == 838 and sum(x["possible"] for x in union.values()) == 196, "Historical baseline changed")
    old_editions = {e["leagueId"]: e for e in D["panel"]["editions"]}
    native = unique_index([{**r, "leagueId": e["leagueId"]} for e in old_editions.values() for r in e["rows"]], "meetingId")
    require(len(native) == 503 and all(k in union and r["leagueId"] == union[k]["leagueId"]
                                     for k, r in native.items()), "Historical binding outside its edition")
    updated = D["inventory"]["registry"]
    require(D["audit"]["captureSha256"] == PINS["inventory"][1] and D["audit"]["registryRevisions"] == updated["revisions"],
            "Registry differs from PC 1 audit")
    require(set(D["panel"]["registryRevisions"]) <= set(updated["revisions"]), "Registry precedes historical baseline")
    shared = {k: set(updated["inventory"][k]) for k in NAMESPACES}
    holdings = {k: shared[k] | set(D["inventory"]["localMain"][k]) | set(D["inventory"]["localEpl"][k]) for k in NAMESPACES}
    previous_later_removals = set()
    for name in ("arlington", "dubai", "riyadh", "summer", "oga"):
        path, digest = D["fall"]["inputs"][name]
        review = pinned(DIR / path, digest)
        removed = set(review["coverage"]["total"]["removedIds"])
        require(not (previous_later_removals & removed), "Repeated historical exclusion")
        previous_later_removals |= removed
    previous_later_removals |= set(D["fall"]["coverage"]["total"]["removedIds"])
    matched = {k for k, r in union.items() if r["possible"] and overlaps(k, native.get(k), holdings)}
    require(previous_later_removals <= matched and
            196 - len(previous_later_removals) == D["fall"]["coverage"]["total"]["maximum"], "Disclosure revisions not reproduced")
    require(all(overlaps(k, native.get(k), shared) for k in previous_later_removals), "Historical exclusions missing from common inventory")

    pc1_full_old = unique_index(D["pc1"]["rows"], "meetingId")
    require(len(pc1_full_old) == 145 and all(k in union and r["editionId"] == union[k]["leagueId"]
                                            for k, r in pc1_full_old.items()), "Duplicate older schedule not proved")
    pc1_rows = D["audit"]["rows"]
    pc1_old = [r for r in pc1_rows if r["meetingId"] in union]
    for r in pc1_old:
        k = r["meetingId"]
        other = native[k]
        require(r["editionId"] == other["leagueId"] and r["seriesId"] == other["seriesId"]
                and set(r["mapIds"]) == set(other["mapIds"]), "Cross-PC identity conflict")
        require(r["status"] in ("known_overlap", "no_recorded_overlap"), "Invalid older audit decision")
        if r["status"] == "no_recorded_overlap":
            require(union[k]["possible"] and k not in matched, "PC 1 candidate on broader exclusion list")

    p2_editions = {e["leagueId"] for e in D["tiers"]["tierCorrections"] if e["tier"] == 2}
    edition_meta = {e["leagueId"]: e for e in D["recent"]["editions"] if e["leagueId"] not in p2_editions}
    accepted_new = unique_index([r for r in pc1_rows if r["editionId"] in edition_meta], "meetingId")
    series_rows = {}
    counts = {}
    for k, r in union.items():
        league = r["leagueId"]
        group = counts.setdefault(league, {"leagueId":league, "edition":r["edition"], "year":r["year"], "played":0,
            "technical":0, "upper":0, "linked":0, "missingLinkMeetingIds":[]})
        require((r["edition"], r["year"]) == (group["edition"], group["year"]), "Conflicting edition IDs")
        group["played"] += 1
        group["technical"] += r["technical"]
        if not r["possible"] or k in matched:
            continue
        group["upper"] += 1
        other = native.get(k)
        if has_link(other):
            group["linked"] += 1
            series_rows[k] = other
        else:
            group["missingLinkMeetingIds"].append(k)

    new_denominator, new_candidates, pages = set(), set(), {}
    for league, e in edition_meta.items():
        require(league not in counts and league not in scope["excludedDevelopmentEditionIds"], "Previously counted edition")
        file = "bo3-2025-panda-" + str(e["edition"]) + ".json"
        pages[file] = D["recent"]["inputs"][file]
        mids = complete_recent(pinned(DIR / file, pages[file]), e, scope["completedBefore"])
        require(not (mids & (union.keys() | new_denominator)), "Duplicate meeting in denominator")
        new_denominator |= mids
        projected = [r for r in accepted_new.values() if r["editionId"] == league]
        require({r["meetingId"] for r in projected} <= mids and
                len(projected) == e["possible"], "Disagreement with PC 1 about 2025 membership")
        for r in projected:
            mid = r["meetingId"]
            if r["status"] == "no_recorded_overlap":
                require(has_link(r) and not overlaps(mid, r, holdings), "2025 candidate has an exclusion")
                series_rows[mid] = r
                new_candidates.add(mid)
            else:
                require(r["status"] == "known_overlap", "Unknown candidate state")
        kept = sum(r["meetingId"] in new_candidates for r in projected)
        counts[league] = {"leagueId":league, "edition":str(e["edition"]), "year":2025, "played":len(mids),
                          "technical":0, "upper":kept, "linked":kept, "missingLinkMeetingIds":[]}

    require(len(series_rows) == len({r["seriesId"] for r in series_rows.values()}), "Duplicate native candidate series")
    maps = list(chain.from_iterable(r["mapIds"] for r in series_rows.values()))
    require(len(maps) == len(set(maps)), "Duplicate native candidate map")
    dup = sum(r["status"] == "no_recorded_overlap" for r in pc1_old)
    require(dup + len(new_candidates) == D["audit"]["counts"]["maximumRemaining"], "PC 1 overlap accounting differs")
    exclude_scope = set(scope["excludedDevelopmentEditionIds"])
    require(not (counts.keys() & exclude_scope), "Development editions withheld from eligibility")
    editions = sorted(counts.values(), key=lambda e: (e["year"],int(e["leagueId"])))
    for e in editions:
        e["missingLinkMeetingIds"].sort(key=int)
    combinations = evaluate_combinations(editions, *counts_args)
    no_dl13 = evaluate_combinations(editions, *counts_args, skip=("11517",))
    played_only = evaluate_combinations([{**e, "played":e["played"]-e["technical"]} for e in editions], *counts_args)
    totals = {k: sum(e[k] for e in editions) for k in ("played","technical","upper","linked")}
    totals.update(editions=len(editions),required=threshold(totals["played"],counts_args[0],ratio))
    return {"format":"bo3-merged-whole-edition-capacity-v1", "cutoff":scope["completedBefore"],
            "inputs":{**{str(path.as_posix()): digest for path, digest in PINS.values()},**pages,
                      **{(DIR / path).as_posix(): digest for name,(path,digest) in D["fall"]["inputs"].items()
                         if name in {"arlington","dubai","riyadh","summer","oga"}}},
            "registryRevisions":len(updated["revisions"]), "registryObservedAt":updated["observedAt"],
            "thresholds":{"series":counts_args[0],"editions":counts_args[1],"coverage":str(ratio)},
            "merge":{"overlappingOlderDenominator":len(pc1_full_old), "overlappingPc1Remaining":dup,
                     "added2025Denominator":len(new_denominator), "added2025Candidates":len(new_candidates),
                     "broadHistoricalRemoved":len(matched), "broadHistoricalUpper":196-len(matched)},
            "totals":totals, "wholeEditionBounds":combinations, "excludeDreamLeague13Sensitivity":no_dl13,
            "excludeThreeTechnicalRowsSensitivity":played_only, "editions":editions,
            "completeGlobalInventory":False, "independentlyAdmitted":0, "targetOutcomesRead":False,
            "registrationPerformed":False, "scoringPerformed":False, "activationAllowed":False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    report = build()
    with args.output.open("xb") as file:
        file.write((json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode())
