"""Replay the field return without reading any outcome of the three target editions."""
from collections import Counter, defaultdict
from datetime import datetime
import gzip
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
E = ROOT / "docs/evidence"
COMMIT = "24c72dc9e4caea9b6859b6b1b4630386bfcc12a1"
FIELD_SHA = "c7bc23f2d3e613cf415744a578d0bf610730c57960bcc0cbed29d95f757c61bb"
FIRST_SHA = "c803460d1089ddaed9624d67e6b91eb5931e8737352b6568ac5d02117541756f"
TARGET_SHA = "ec9c331975ade2b640667902d0920743e699ec2827fa28e9817e741ff24c9f3b"
TREE = ".tools/s1-07-client-mapping/tree.json"
FROZEN = ".tools/v1-retest-freeze-20261110/bundle/frozen/input.json"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def checked(data, digest):
    require(hashlib.sha256(data).hexdigest() == digest, "unexpected source bytes")
    return data


def transfer(file, sha):
    data = subprocess.check_output(["git", "show", COMMIT + ":docs/evidence/" + file], cwd=ROOT)
    return json.loads(checked(data, sha))


def validate(first, fields, manifest):
    require(fields["format"] == "wallachia-fields-screen-v1" and fields["firstReportSha256"] == FIRST_SHA
            and fields["manifestSha256"] == first["manifestSha256"] == TARGET_SHA, "report lineage")
    expected = {}
    for row in first["hits"] + first["unread"]:
        path = row["path"].removeprefix("dotaanalitic/")
        if path.startswith((".tools/s309-wallachia-old-pc/", ".tools/uv-cache/")):
            continue
        require(path not in expected, "duplicate original path")
        expected[path] = row
    results = {row["path"]: row for row in fields["hits"]}
    require(not fields["unread"] and len(expected) == len(fields["hits"]) == fields["counts"]["textFiles"] == 85
            and set(results) == set(expected), "incomplete or duplicate field inventory")
    allowed = set(manifest["maps"] + manifest["openDotaSeries"] + manifest["pandaScoreMeetings"])
    allowed.update("season-" + n for n in ("3", "4", "5"))
    for path, row in results.items():
        old = expected[path]
        digest = old.get("sha256")
        require(re.fullmatch("[a-f0-9]{64}", row["sha256"]) and row["hashPinned"] is bool(digest)
                and (not digest or row["sha256"] == digest), "file binding: " + path)
        found = set()
        for key, count in row["contexts"].items():
            token, category = key.split("/", 1)
            require(token in allowed and category and type(count) is int and count > 0, "invalid context")
            found.add(token)
        original = {n for k in ("maps", "openDotaSeries", "pandaScoreMeetings") for n in old.get(k, [])}
        original.update("season-" + n for n in old.get("editionNames", []))
        require(not row["missingExpected"] and original <= found, "missing original match: " + path)
    return results


def tree_proof(row):
    source = json.loads((E / "s1-07-client-mapping-review.json").read_bytes())
    pin = next(r for r in source["requests"] if r["name"] == "tree.json")
    require(row["sha256"] == pin["sha256"], "tree is not the previously reviewed file")
    raw = checked((ROOT / ".tools/wallachia-intake-steam-tree.json").read_bytes(), pin["sha256"])
    tree = json.loads(raw)
    matches = {}
    for key, count in row["contexts"].items():
        token, category = key.split("/", 1)
        regex = re.compile(r"(?<![0-9])" + re.escape(token) + r"(?![0-9])")
        found = []
        for entry in tree["tree"]:
            for field, value in entry.items():
                if not regex.search(str(value)):
                    continue
                sha = entry["sha"]
                require(field in ("sha", "url") and re.fullmatch("[a-f0-9]{40}", sha)
                        and regex.search(sha) and (field == "sha" or value.endswith("/" + sha)), "non-blob reference")
                found.append(sha)
        require(category == "other/substring" and len(found) == count == len(regex.findall(raw.decode())), "tree count mismatch")
        matches[token] = {"occurrences": count, "blobIds": sorted(set(found))}
    return {"url": pin["url"], "sha256": pin["sha256"], "matches": matches}


def edition_links(panda_tokens):
    raw = checked((E / "s3-09-wallachia-series-registers.json.gz").read_bytes(),
                  "9a438091827ef04003face2cc5d4fa0119998b410bf10ea6dc6ec8ae8515c0d0")
    graph, registers = [json.loads(checked(r["content"].encode(), r["sha256"])) for r in json.loads(gzip.decompress(raw))]
    result = {}
    for s, register in zip(graph["snapshots"], registers):
        native = {}
        for node in s["graph"]:
            if not (node["type"] == 2 and node["started"] and node["completed"]):
                continue
            ids = {k["id"] for k in node["games"]}
            games = [g for g in graph["opendota"]["rows"] if g["leagueid"] == s["edition"] and g["match_id"] in ids]
            if len(ids) == len(games) == len(node["games"]) and len(ids) in (2, 3):
                native[node["seriesId"]] = (set(node["teams"]), sorted(g["start_time"] for g in games))
        pairs = []
        for row in register["rows"]:
            if row["format"] != 3 or row["forfeit"] is not False or row["status"] != "finished":
                continue
            games = sorted(row["games"], key=lambda g: g["position"])
            if not all(g["beginAt"] for g in games) or [g["position"] for g in games] != list(range(1, len(games)+1)):
                continue
            times = [int(datetime.fromisoformat(g["beginAt"].replace("Z", "+00:00")).timestamp()) for g in games]
            candidates = []
            for sid, (_, starts) in native.items():
                if len(times) == len(starts):
                    offsets = [a-b for a, b in zip(times, starts)]
                    if max(abs(n) for n in offsets) <= 300:
                        candidates.append((sid, offsets))
            if len(candidates) == 1:
                sid, offsets = candidates[0]
                pairs.append((row["id"], row["teams"], sid, offsets))
        frequency = Counter(p[2] for p in pairs)
        unique = [p for p in pairs if frequency[p[2]] == 1]
        for pid, teams, sid, offsets in unique:
            if pid not in panda_tokens:
                continue
            team_matches = []
            for team in teams:
                other = [native[n][0] for i, names, n, _ in unique if i != pid and team in names]
                compatible = set.intersection(*other) & native[sid][0] if other else set()
                require(len(compatible) == 1, "ambiguous team correspondence")
                team_matches.append({"name": team, "nativeTeam": compatible.pop(), "otherMeetings": len(other)})
            require({t["nativeTeam"] for t in team_matches} == native[sid][0], "team pair mismatch")
            result[pid] = {"nativeSeries": sid, "edition": s["edition"], "offsetSeconds": offsets, "teams": team_matches}
    require(set(result) == set(panda_tokens), "ambiguous meeting correspondence")
    return result


def review():
    first = transfer("wallachia-folder-result.json", FIRST_SHA)
    fields = transfer("wallachia-fields-result.json", FIELD_SHA)
    with ZipFile(E / "s3-09-wallachia-old-pc.zip") as z:
        manifest = json.loads(checked(z.read("wallachia-archive-targets.json"), TARGET_SHA))
    rows = validate(first, fields, manifest)
    tree = tree_proof(rows[TREE])
    frozen = rows[FROZEN]
    capsule = json.loads((E / "s3-03-v1-retest-evaluation.json").read_bytes())["firstScoring"]["capsuleSha256"]
    require(capsule == frozen["sha256"], "historical capsule mismatch")
    contexts = defaultdict(list)
    for path, row in rows.items():
        if not path.startswith(".tools/"):
            continue  # Current S3-09 tests, documentation and research outputs are retained in the original report.
        for key in row["contexts"]:
            token, category = key.split("/", 1)
            if not token.startswith("season-"):
                contexts[token].append((path, category))
    digest_only, git_only, unresolved = [], [], []
    for token, seen in sorted(contexts.items()):
        if all(c in ("digest/substring", "digest/hex64/substring") for _, c in seen):
            digest_only.append(token)
        elif token in tree["matches"] and all(p == TREE for p, _ in seen):
            git_only.append(token)
        else:
            unresolved.append(token)
    links = edition_links(set(unresolved) & set(manifest["pandaScoreMeetings"]))
    native = {links[t]["nativeSeries"] if t in links else t for t in unresolved}
    replay = json.loads((E / "s3-09-wallachia-profile-elo.json").read_bytes())["replay"]
    ready = {r["seriesId"] for r in replay if not r["membershipHeld"] and r["status"] == "ready"}
    screen = json.loads((E / "s3-09-wallachia-bo3-input-screen.json").read_bytes())
    exposed = {r["seriesId"] for ed in screen["editions"] for r in ed["rows"] if r["overlap"]}
    require(native <= ready | exposed, "unaccounted meeting")
    require(set(unresolved) <= set(manifest["openDotaSeries"] + manifest["pandaScoreMeetings"]), "unexpected historical map hit")
    external = json.loads(checked((E / "s3-09-wallachia-nontarget-receipt-fields.json").read_bytes(),
                                  "cc8359e2c03cd6f0f7bb6fbe9623b02824d778b98ffd869016d220125ca46008"))
    ledger = json.loads(checked((ROOT / ".tools/s304-series-reconciliation-r1.json").read_bytes(),
                                "ddffc46af97c411bba20e5d3c407a30584f8be076e8511f866df3eb73173c9e3"))
    source_groups = defaultdict(list)
    for s in ledger["result"]["input"]["sources"]:
        source_groups[(s.get("filePath", s["path"]), s["sha256"])].extend(s["rows"])
    for r in external:
        require(r["token"] in unresolved and r["series"] not in manifest["openDotaSeries"] and
                r["id"] not in manifest["maps"] and r["league"] not in {"17891", "18058", "18358"}, "target receipt")
        matched = [row for p, row in rows.items() if "/map-" + r["id"] + "." in p]
        require(matched and all(sum(n for k,n in row["contexts"].items() if k.split("/")[0] == r["token"]) ==
                                r["occurrences"] for row in matched), "receipt occurrence mismatch")
        for h in matched:
            records = source_groups[(h["path"], h["sha256"])]
            require(len(records) == 1 and records[0]["matchId"] == r["id"] and
                    json.loads(records[0]["seriesKey"]) == ["opendota", r["series"]], "archived native identity")
    denom = sum(s["valveNodes"] for s in json.loads((E / "s3-09-wallachia-profile-elo.json").read_bytes())["summary"])
    policy = json.loads((ROOT / "tools/research/series-validation-policy.json").read_bytes())["evaluation"]
    needed = max(policy["minimumSeriesPerFormat"], math.ceil(denom * policy["minimumCoverage"]))
    return {"format": "wallachia-returned-field-review-v1", "commit": COMMIT, "sha256": FIELD_SHA,
            "files": len(rows), "priorHashesMatched": sum(r["hashPinned"] for r in rows.values()),
            "archivesListedOutsideFieldReview": len(first["archivesForReview"]),
            "frozenInput": {"sha256": capsule, "matches": frozen["contexts"]}, "treeProof": tree,
            "historicalNumericTokens": len(contexts), "digestFieldOnly": digest_only, "gitBlobOnly": git_only,
            "provisionalTokens": unresolved, "inferredPandaLinks": links,
            "provisionalReadySeries": sorted(ready & native), "alreadyExposedSeries": sorted(native & exposed),
            "inputReady": len(ready), "afterProvisionalHolds": len(ready-native), "denominator": denom,
            "required": needed, "provisionalOnly": True, "globalInventoryComplete": False,
            "registered": False, "targetSeriesScored": 0}


if __name__ == "__main__":
    print(json.dumps(review(), sort_keys=True, indent=2))
