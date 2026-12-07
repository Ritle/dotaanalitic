"""Verify recoverable series outcomes from stored bracket edges and opponent IDs."""
import json
from pathlib import Path

from legacy_bo3_catalog import digest


def routes(nodes, pairs, candidates):
    by_node = {n["node"]: n for n in nodes}
    if len(by_node) != len(nodes):
        raise ValueError("non-unique bracket node")
    evidence = {}
    for n in nodes:
        sid = str(n["series"])
        if sid not in candidates or sid not in pairs or n["win"] == n["loss"]:
            continue
        inferred = set()
        edges = []
        for field in ("win", "loss"):
            child = by_node.get(n[field])
            if not child or child is n or n["node"] not in child["parents"]:
                continue
            child_sid = str(child["series"])
            if child_sid == sid or child_sid not in pairs:
                continue
            common = pairs[sid] & pairs[child_sid]
            if len(common) == 1:
                inferred.update(common if field == "win" else pairs[sid] - common)
                edges.append({"route": field, "successorSeriesId": child_sid})
        if edges:
            if len(inferred) != 1 or sid in evidence:
                raise ValueError("inconsistent or duplicate bracket evidence")
            evidence[sid] = edges
    return evidence


def archive_routes(root, ed, grid, candidates):
    edge_file = {"12548": "bo3-2020-grid-12548.json", "12906": "bo3-2021-grid-12906.json",
                 "14173": "bo3-2022-bracket-edges-14173.json", "14388": "bo3-2022-bracket-edges-14388.json"}.get(ed)
    if edge_file is None:
        return None
    team_file = {"12548": "bo3-2020-maps.json", "12906": "bo3-2021-maps.json"}.get(ed, "bo3-2022-teams.json")
    def load(name):
        data = (Path(root) / name).read_bytes()
        return json.loads(data), digest(data)
    edge_data, edge_sha = load(edge_file)
    teams, team_sha = load(team_file)
    meetings = projected_routes(ed, grid, candidates, edge_data["nodes"], teams["rows"])
    return {"sources": {edge_file: edge_sha, team_file: team_sha}, "meetings": meetings}


def projected_routes(ed, grid, candidates, edges, team_rows):
    by_map = {}
    for m in team_rows:
        if str(m["leagueid"]) != ed:
            continue
        pair = frozenset(str(m[k]) for k in ("radiant_team_id", "dire_team_id"))
        if len(pair) == 2 and all(t.isdecimal() and int(t) > 0 for t in pair):
            mid = str(m["match_id"])
            if mid in by_map and by_map[mid] != pair:
                raise ValueError("conflicting teams for one map")
            by_map[mid] = pair
    pairs = {}
    completed = {str(n["seriesId"]): n for n in grid["nodes"] if n["started"] and n["completed"]}
    edge_nodes = {str(n["series"]): n["node"] for n in edges if n["series"]}
    for s in grid["infos"]:
        maps = [str(m) for m in s["maps"]]
        sid = str(s["seriesId"])
        node = completed.get(sid)
        if (not node or edge_nodes.get(sid) != int(node["nodeId"]) or
                not maps or set(maps) != set(map(str, node["maps"])) or not all(m in by_map for m in maps)):
            continue
        pair_set = {by_map[m] for m in maps}
        if len(pair_set) == 1:
            if sid in pairs and pairs[sid] != by_map[maps[0]]:
                raise ValueError("conflicting teams for one series")
            pairs[sid] = by_map[maps[0]]
    anchored = {str(s["seriesId"]) for s in grid["infos"] if str(s["seriesId"]) in candidates
                and s["maps"] and set(map(str, s["maps"])) == set(candidates[str(s["seriesId"])]["mapIds"])}
    checked = routes(edges, pairs, anchored)
    return {candidates[sid]["meetingId"]: path for sid, path in sorted(checked.items())}
