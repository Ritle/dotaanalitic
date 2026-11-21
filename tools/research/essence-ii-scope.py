"""Outcome-free membership, archived ID screening and exact whole-edition capacity."""
import collections
import datetime as dt
import gzip
import hashlib
import itertools
import json
import math
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = "docs/evidence/"
REPORT = ROOT / EVIDENCE / "s3-09-essence-ii-scope.json"
GIT_BASE = "525110947ad71771229ca7a43369e77154ec01ac"
CAPTURES = {
    "20009": ("essence-ii", "4ee233748554740e1acc9e6b936ece94b343c661780cee265ba2d34fd1a5c08a"),
    "17419": ("slam-iv", "54ba4d27e46f0eca8ba63e1c1b39914d6bb71ef81cffd99d7e1bd3a4c518f143"),
    "17420": ("slam-v", "370d07d31c01ca414b6f6bfd1a31eb667b895978c339b13e42bee0e2bb137225"),
}


def load(path, expected):
    data = (ROOT / path).read_bytes()
    assert hashlib.sha256(data).hexdigest() == expected, path
    return json.loads(gzip.decompress(data) if path.endswith(".gz") else data)


def club(name):
    value = re.sub(r"[^a-z0-9]", "", name.lower())
    return {"1wteam": "1win", "auroragaming": "aurora"}.get(value, value)


def meetings(source, normalize=club, later_clocks=None):
    maps = {r["match_id"]: r for r in source["maps"]["data"]}
    assert len(maps) == len(source["maps"]["data"])
    fixtures = [m for m in source["fixtures"]["data"] if m["bestOf"] == 3 and m["status"] == "finished" and m["forfeit"] is False]
    nodes = source["valve"]["data"]["nodes"]
    assert len(nodes) == len(fixtures)
    groups = collections.defaultdict(list)
    for m in maps.values():
        if m["series_type"] == 1:
            groups[m["series_id"]].append(m["match_id"])
    rows = []
    for n in nodes:
        sid = n["series"]
        ids = sorted(n["maps"])
        assert len(ids) in (2, 3) and len(set(ids)) == len(ids) and ids == sorted(groups[sid])
        registered = [r for r in source["valve"]["data"]["series"] if r["id"] == sid]
        assert len(registered) == 1 and sorted(registered[0]["maps"]) == ids
        first = min((maps[i] for i in ids), key=lambda m: m["start_time"])
        clubs = {normalize(first[k]) for k in ("radiant", "dire")}
        assert len(clubs) == 2
        for i in ids:
            assert {maps[i][k] for k in ("radiant_team_id", "dire_team_id")} == {first[k] for k in ("radiant_team_id", "dire_team_id")}
        matching = []
        for f in fixtures:
            timestamp = dt.datetime.fromisoformat(f["firstStart"].replace("Z", "+00:00")).timestamp()
            delta = abs(first["start_time"] - timestamp)
            if clubs != {normalize(name) for name in f["clubs"]}:
                continue
            later_match = False
            if delta > 1800 and later_clocks and f["id"] in later_clocks:
                clocks = later_clocks[f["id"]]
                games = sorted((maps[i]["start_time"] for i in ids))
                later_match = (len(games) == len(clocks) and clocks[0] == timestamp
                               and all(abs(a-b) <= 60 for a,b in zip(games[1:], clocks[1:])))
            if delta <= 1800 or later_match:
                matching.append((f, int(delta)))
        assert len(matching) == 1, sid
        f, delta = matching[0]
        rows.append(dict(series=sid, maps=ids, node=n["id"], panda=f["id"], stage=f["stage"], firstStartDeltaSeconds=delta,
                         disclosedClub=any(c.startswith("teamliqui") for c in clubs)))
    assert len({r["panda"] for r in rows}) == len(fixtures)
    assert len({r["series"] for r in rows}) == len(nodes)
    assert len({i for r in rows for i in r["maps"]}) == sum(len(r["maps"]) for r in rows)
    return rows, sorted(set(groups) - {r["series"] for r in rows})


def archive_paths(ids):
    pattern = "(^|[^0-9])(" + "|".join(sorted(ids)) + ")([^0-9]|$)"
    raw = subprocess.check_output(["git", "log", GIT_BASE, "--format=", "--name-only", "-G", pattern, "--", "docs", "reports"], cwd=ROOT)
    return sorted(set(raw.decode().split()) - {""})


def exposure_keys(previous):
    def prior(path):
        return load(path, previous["inputs"][path])
    floor = prior(".tools/s304-dl30-exposure-ids-r2.json")
    archive = prior(".tools/s304-series-reconciliation-r1.json")["result"]["ledger"]
    ledger = prior(EVIDENCE+"s3-09-series-exposure-review-r3.json")
    known_maps = set(floor["mapIds"] + archive["mapIds"] + ledger["mapIds"])
    known_keys = set(floor["canonicalSeriesKeys"] + archive["canonicalSeriesKeys"] + ledger["seriesKeys"])
    def key(provider, sid):
        return json.dumps([provider,sid], separators=(",", ":"))
    for path in [".tools/s309-summer-history-current.json", ".tools/s309-wallachia-replayed-inventory-profiles.json"]:
        s = prior(path)["source"]
        known_maps.update(m["matchId"] for m in s["candidates"])
        known_keys.update(key(a["provider"],a["providerSeriesId"]) for a in s["aliases"])
    return known_maps, known_keys


def calculate():
    previous = load(EVIDENCE+"s3-09-bo3-summer-screen.json", "9f06e677ec444be4a2e36dae0694b108219abb9589e186a251c10b623e45c834")
    known_maps, known_keys = exposure_keys(previous)
    def key(provider, sid):
        return json.dumps([provider,sid], separators=(",", ":"))
    def prior(path):
        return load(path, previous["inputs"][path])
    counts = {e["league"]: dict(e) for e in previous["ceiling"] + previous["crossYear"]["additional"]}
    editions = {}
    for league,(slug,digest) in CAPTURES.items():
        data = load(EVIDENCE+"s3-09-"+slug+"-membership.json.gz",digest)
        rows, unmatched = meetings(data)
        for r in rows:
            r["reasons"] = []
            if known_maps.intersection(r["maps"]) or key("opendota",r["series"]) in known_keys or key("pandascore",r["panda"]) in known_keys:
                r["reasons"].append("prior_archive_or_database")
            if r.pop("disclosedClub") and league == "20009":
                r["reasons"].append("placement_fragment_exposure")
        # Search exact native IDs in archived textual docs/reports, without reading result lines.
        def ids(row):
            return [row["series"],row["panda"],*row["maps"]]
        paths = archive_paths({i for r in rows for i in ids(r)})
        if paths:
            for r in rows:
                hits = archive_paths(ids(r))
                if hits:
                    r["archivedPaths"] = hits
                    r["reasons"].append("prior_text_id_requires_review")
        counts[league] = dict(league=league,observed=len(rows),upper=sum(not r["reasons"] for r in rows))
        editions[league] = dict(sourceSha256=digest,edition=data["catalog"]["data"][0],rows=rows,unmatchedOpenDotaGroups=unmatched,
                                archivedPaths=paths,**counts[league])
    policy = prior("tools/research/series-validation-policy.json")["evaluation"]
    def capacity(ids):
        den = sum(counts[i]["observed"] for i in ids)
        upper = sum(counts[i]["upper"] for i in ids)
        return dict(leagues=list(ids),denominator=den,upper=upper,required=max(policy["minimumSeriesPerFormat"],math.ceil(den*policy["minimumCoverage"])))
    alternatives = []
    for length in range(policy["minimumEventsPerFormat"],len(counts)+1):
        for ids in itertools.combinations(counts,length):
            w = capacity(ids)
            if w["upper"] >= w["required"]:
                alternatives.append(w)
    return dict(format="essence-ii-scope-v1", purpose="independent_scope_screen",gitBase=GIT_BASE,
                archiveScope="Known ID ledgers, two inventory snapshots and Git textual docs/reports up to baseline; global exposure unresolved",
                tierSource="https://liquipedia.net/dota2/Tier_1_Tournaments",
                exposure="A tier listing disclosed a champion name fragment. Hold all Essence II BO3 of the matching club.",
                editions=editions,originalWindow=capacity(previous["crossYear"]["possible"][0]["leagues"]),possible=alternatives,
                registered=False,scored=0)


if __name__ == "__main__":
    assert sys.argv[1:] in (["build"], ["verify"])
    result = calculate()
    if sys.argv[1] == "build":
        with REPORT.open("x",encoding="utf-8",newline="\n") as stream:
            stream.write(json.dumps(result,indent=2)+"\n")
    else:
        assert json.loads(REPORT.read_bytes()) == result
    print(result["originalWindow"],result["possible"])
