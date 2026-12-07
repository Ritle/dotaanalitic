"""Screen structured archives for populated outcomes without writing outcome values."""
import argparse
import csv
import gzip
import io
import json
import os
import re
import zipfile
from collections import Counter
from pathlib import Path

from bo3_archive_routes import archive_routes
from legacy_bo3_catalog import CATALOG, MAX_MEMBER, PANEL, digest, key, verified_json


EXTENSIONS = {".json", ".jsonl", ".ndjson", ".csv", ".zip", ".gz"}
SKIP = {".git", ".venv", "node_modules", "dist", "build", "site-packages", "corepack",
        "pgdata", "pgsql", "private-owner", "backups", "playwright", "ms-playwright"}
IDS = {"matchid": "map", "mapid": "map", "opendotamatchid": "map",
       "seriesid": "series", "opendotaseriesid": "series", "meetingid": "meeting",
       "pandascoremeetingid": "meeting", "pandascorematchid": "meeting", "fixtureid": "meeting"}
WIN = {"winnerid", "winnerteamid", "winningteamid", "radiantwin", "isradiantvictory",
       "winner", "serieswinner", "winningteam", "winningside"}


def has_winner(field, value):
    if field in {"radiantwin", "isradiantvictory"}:
        return isinstance(value, bool) or str(value).lower() in {"true", "false", "0", "1"}
    if isinstance(value, dict):
        value = value.get("id")
    return (type(value) in (str, int) and
            (str(value).isdigit() and int(value) > 0 or str(value).lower() in {"radiant", "dire", "a", "b"}))


def records(node, ids, found, review):
    if isinstance(node, dict):
        targets = set()
        fields = {}
        for name, value in node.items():
            k = key(name)
            fields[k] = value
            if type(value) in (str, int):
                kind = IDS.get(k)
                if k == "series" and ("league" in node or "edition" in node or "teams" in node):
                    kind = "series"
                if k == "id" and ("radiant_win" in node or "radiantWin" in node):
                    kind = "map"
                if kind and (kind, str(value)) in ids:
                    targets.add((kind, str(value)))
                if k == "id" and "opponents" in node and ("games" in node or "winner_id" in node):
                    if ("meeting", str(value)) in ids:
                        targets.add(("meeting", str(value)))
        if targets:
            winners = {k for k in WIN & fields.keys() if has_winner(k, fields[k])}
            found.update((kind, number, field) for kind, number in targets for field in winners)
            for k in {"score", "results", "radiantscore", "direscore", "placement", "standings"} & fields.keys():
                if fields[k] is not None and fields[k] != []:
                    review.update((kind, number, k) for kind, number in targets)
        for value in node.values():
            records(value, ids, found, review)
    elif isinstance(node, list):
        for value in node:
            records(value, ids, found, review)
    elif isinstance(node, str) and node.lstrip().startswith(("{", "[")):
        try:
            nested = json.loads(node)
        except ValueError:
            return
        records(nested, ids, found, review)


def capacity_report(report, panel):
    states = Counter()
    exposed = {id for e in report["editions"] for id in (e["projection"]["routes"] or {}).get("meetings", {})}
    ids = {kind: {value: r["meetingId"] for r in panel["rows"] for value in values(r) if value}
           for kind, values in (("map", lambda r: r["mapIds"]), ("series", lambda r: [r["seriesId"]]),
                                ("meeting", lambda r: [r["meetingId"]]))}
    for source in report["sources"]:
        exposed.update(ids[kind][value] for kind, value, _ in source["winnerFields"])
    for r in panel["rows"]:
        states["exposed" if r["editionId"] == "14268" or r["meetingId"] in exposed else r["status"]] += 1
    ceiling = sum(e["remainingMaximum"] for e in report["editions"])
    if ceiling != states["no_recorded_overlap"]:
        raise ValueError("per-edition ceiling disagrees with panel")
    return {"played": len(panel["rows"]), "maximum": ceiling, "statuses": dict(states),
            "minimumSeries": panel.get("minimumSeries"), "independentlyAdmitted": 0}


def run(panel, catalog, roots):
    rows = [r for r in panel["rows"] if r["editionId"] != "14268"]
    ids = {(kind, str(v)): r for r in rows for kind, values in
           (("meeting", [r["meetingId"]]), ("series", [r["seriesId"]]), ("map", r["mapIds"]))
           for v in values if v}
    old = {f["sha256"] for f in catalog["files"]}
    seen, hits, grids = set(), [], {}
    counts, gaps = Counter(), Counter()
    # Check only runs of digits, so time is independent of the number of panel IDs.
    literals = {v.encode() for _, v in ids}
    numbers = re.compile(rb"[0-9]{6,}")
    outcome_keys = re.compile(rb"winner|winning|radiant_?win|radiantvictory|score|results|placement|standings", re.I)
    raw_hashes = set()
    for ed in sorted({r["editionId"] for r in rows}):
        files = sorted(roots[0].glob(f"*grid-{ed}.json"))
        if len(files) != 1:
            raise ValueError(f"expected one grid projection for {ed}")
        body = files[0].read_bytes()
        obj = json.loads(body)
        raw = obj.get("rawSha256") or obj["source"]["sha256"]
        raw_hashes.add(raw)
        maps = {str(m) for record in obj["grid"]["infos"] for m in record["maps"]}
        grids[ed] = {"file": files[0].name, "sha256": digest(body), "rawSha256": raw,
                     "capturedAt": obj.get("fetchedAt") or obj["source"]["at"],
                     "routes": archive_routes(roots[0], ed, obj["grid"], {r["seriesId"]: r for r in rows
                                              if r["editionId"] == ed and r["seriesId"]}),
                     "candidateSeriesWithAllMapIds": sum(r["status"] == "no_recorded_overlap"
                          and bool(r["mapIds"]) and set(r["mapIds"]) <= maps for r in rows if r["editionId"] == ed)}

    def inspect(data, name, depth=0):
        sha = digest(data)
        if sha in seen or sha in old:
            return
        seen.add(sha)
        if depth > 4:
            gaps["nestingLimit"] += 1
            return
        if data.startswith(b"PK\x03\x04"):
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                total = 0
                for member in archive.infolist():
                    if member.is_dir() or Path(member.filename).suffix.lower() not in EXTENSIONS:
                        continue
                    total += member.file_size
                    if member.file_size > MAX_MEMBER or total > MAX_MEMBER * 4 or member.flag_bits & 1:
                        gaps["archiveLimit"] += 1
                        continue
                    inspect(archive.read(member), name + "!" + member.filename, depth + 1)
            return
        if data.startswith(b"\x1f\x8b"):
            with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
                expanded = stream.read(MAX_MEMBER + 1)
            if len(expanded) > MAX_MEMBER:
                gaps["sizeLimit"] += 1
            else:
                inspect(expanded, name.removesuffix(".gz"), depth + 1)
            return
        counts["screenedBodies"] += 1
        if data.startswith((b"\xff\xfe", b"\xfe\xff")):
            data = data.decode("utf-16").encode()
        if not any(m.group() in literals for m in numbers.finditer(data)):
            return
        counts["idTokenBodies"] += 1
        if not outcome_keys.search(data):
            return
        found, review = set(), set()
        try:
            if name.lower().endswith(".csv"):
                for row in csv.DictReader(io.StringIO(data.decode("utf-8-sig"))):
                    records(row, ids, found, review)
            elif name.lower().endswith((".jsonl", ".ndjson")):
                for line in data.splitlines():
                    if line.strip():
                        records(json.loads(line), ids, found, review)
            else:
                records(json.loads(data), ids, found, review)
        except (ValueError, UnicodeError, RecursionError, csv.Error):
            gaps["unparsedTokenBodies"] += 1
        if found or review:
            hits.append({"path": name, "sha256": sha, "winnerFields": sorted(found), "review": sorted(review)})

    for index, root in enumerate(roots):
        for folder, dirs, files in os.walk(root):
            dirs[:] = sorted(d for d in dirs if d.lower() not in SKIP and not d.startswith(".")
                             and "-test-" not in d and not d.startswith("postgresql-"))
            for filename in sorted(files):
                path = Path(folder, filename)
                if path.suffix.lower() not in EXTENSIONS or filename.startswith(("seven-", "s3-09-pc1-seven-")):
                    continue
                if any(term in filename.lower() for term in ("credential", "secret", "private-owner", "access.json")):
                    continue
                if path.stat().st_size > MAX_MEMBER:
                    gaps["sizeLimit"] += 1
                    continue
                counts["filesVisited"] += 1
                try:
                    inspect(path.read_bytes(), str(index) + "/" + path.relative_to(root).as_posix())
                except (zipfile.BadZipFile, gzip.BadGzipFile, EOFError):
                    gaps["unreadArchive"] += 1
    direct = {ids[(kind, number)]["meetingId"] for file in hits for kind, number, _ in file["winnerFields"]}
    editions = []
    for ed in sorted(grids):
        pool = {r["meetingId"] for r in rows if r["editionId"] == ed and r["status"] == "no_recorded_overlap"}
        recoverable = set((grids[ed]["routes"] or {}).get("meetings", {}))
        editions.append({"editionId": ed, "previousMaximum": len(pool), "newWinnerFieldHits": sorted(pool & direct),
                         "newFromRoutes": sorted(pool & recoverable),
                         "remainingMaximum": len(pool - direct - recoverable), "projection": grids[ed]})
    report = {"format": "bo3-late-archive-screen-v1", "panel": PANEL, "catalogue": CATALOG,
            "counts": dict(counts), "gaps": dict(gaps), "matchedRawHashes": sorted(raw_hashes & seen),
            "editions": editions, "sources": hits, "independentlyAdmitted": 0}
    report["capacity"] = capacity_report(report, panel)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("panel", "catalog", "output"):
        parser.add_argument(arg, type=Path)
    parser.add_argument("roots", nargs="+", type=Path)
    args = parser.parse_args()
    result = run(verified_json(args.panel, PANEL), verified_json(args.catalog, CATALOG), args.roots)
    with args.output.open("x", encoding="utf-8", newline="\n") as out:
        json.dump(result, out, indent=2)
        out.write("\n")
