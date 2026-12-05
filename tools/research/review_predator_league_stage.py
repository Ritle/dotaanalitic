"""Reconcile Predator League game records with the archived 2026 coverage audit."""
import hashlib
import json
from collections import defaultdict
from datetime import datetime
from pathlib import Path


def check(value, error):
    if not value:
        raise ValueError(error)


sources = {}


def load(path, expected=None):
    data = Path(path).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    check(expected is None or expected == digest, f"Source changed: {path}")
    sources[path] = digest
    return json.loads(data)


audit = load("docs/evidence/2026-tournament-history-coverage-audit.json")
missing = set(next(r for r in audit["results"] if r.get("leagueId") == "18999")["missing"])
archive = audit["sources"]["metadata"]
metadata = load(archive["file"], archive["sha256"])
rows = [r for r in metadata["rows"] if r["leagueid"] == 18999]
slots = defaultdict(list)
for row in load(".tools/predator-18999-slots.json")["rows"]:
    slots[row["match_id"]].append(row)
extra = load(".tools/predator-8644456887.json")
check(extra["leagueid"] == 18999 and str(extra["match_id"]) not in slots, "Unexpected extra ID")
rows.append(extra)
slots[str(extra["match_id"])] = [dict(p, **{k: extra[k] for k in ("series_id", "radiant_team_id", "dire_team_id")}) for p in extra["players"]]
valve = load(".tools/predator-18999-valve.json")
check(valve["info"]["league_id"] == 18999, "Wrong Valve league")
series = {}
for group in valve["series_infos"]:
    for mid in group["match_ids"]:
        check(mid not in series, "Duplicate Valve map")
        series[mid] = group
ids = {str(r["match_id"]) for r in rows}
check(len(ids) == len(rows) and ids == slots.keys() == series.keys() and missing <= ids, "Inventory mismatch")

games = {}
for match in load(".tools/predator-19733-meetings.json"):
    check(match["tournament_id"] == 19733, "Wrong stage")
    for game in match["games"]:
        check(game["status"] == "finished" and not game["forfeit"] and game["length"] > 0, "Unplayed game")
        check(game["length"] not in games, "Ambiguous game duration")
        games[game["length"]] = match, game

teams = {}
assignments = []
used = set()
for row in rows:
    mid = str(row["match_id"])
    lineup = slots[mid]
    pair = {series[mid]["team_id_1"], series[mid]["team_id_2"]}
    check(len(pair) == 2 and 0 not in pair, "Unidentified team")
    check(len(lineup) == 10 and {p["player_slot"] for p in lineup} == set(range(5)) | set(range(128,133))
          and len({int(p["account_id"]) for p in lineup if 0 < int(p["account_id"]) < 4294967295}) == 10
          and len({p["hero_id"] for p in lineup if p["hero_id"] > 0}) == 10, "Invalid map slots")
    check(all({p["radiant_team_id"], p["dire_team_id"]} == pair and
              int(p["series_id"]) == int(row["series_id"]) == series[mid]["series_id"] for p in lineup),
          "Valve/slot protocol conflict")
    entry = dict(matchId=mid, seriesId=str(row["series_id"]), duration=row["duration"],
                 missingInPriorAudit=mid in missing, pandaGameId=None)
    if row["duration"] in games:
        m, g = games[row["duration"]]
        delta = int(datetime.fromisoformat(g["begin_at"]).timestamp()) - int(row["start_time"])
        check(abs(delta) < 3600 and g["id"] not in used, "Ambiguous game clock")
        used.add(g["id"])
        opponents = [t["opponent"] for t in m["opponents"]]
        check(len({t["id"] for t in opponents}) == 2, "Incomplete opponents")
        for t in opponents:
            teams.setdefault(t["id"], pair.copy()).intersection_update(pair)
        entry.update(pandaGameId=str(g["id"]), meetingId=str(m["id"]), startDeltaSeconds=delta,
                     pandaTeams=[str(t["id"]) for t in opponents])
    assignments.append(entry)

check(len(used) == len(games) and all(len(s) == 1 for s in teams.values())
      and len(set.union(*teams.values())) == len(teams), "Non-unique team mapping")
print(json.dumps(dict(leagueId="18999", stageId="19733", sourceSha256=sources,
                      pandaToValveTeams={str(k): str(next(iter(v))) for k,v in teams.items()},
                      maps=assignments), indent=2))
