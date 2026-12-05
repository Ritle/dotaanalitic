"""Reconcile the archived FISSURE Universe Episode 8 maps with Valve and PandaScore."""
import hashlib
import json
from collections import defaultdict
from datetime import datetime
from pathlib import Path

LEAGUE = "19239"
EDITION = "10121"
STAGES = {
    "19895": ("Play-In Group A", "GROUP A"),
    "19896": ("Play-In Group B", "GROUP B"),
    "19897": ("Play-In Group C", "GROUB C"),
    "19898": ("Play-In Group D", "GROUP D"),
    "19899": ("Play-In Playoffs", "Play-in Final Stage"),
    "19900": ("Playoffs", "Playoff"),
}
EXTRAS = ("8664572838", "8671462249")
FIELDS = ("series_id", "radiant_team_id", "dire_team_id", "duration", "start_time", "radiant_win")
SLOTS = {*range(5), *range(128, 133)}
sources = {}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(path, expected=None):
    raw = Path(path).read_bytes()
    sha = digest(raw)
    require(expected is None or expected == sha, f"Source changed: {path}")
    sources[path] = sha
    return json.loads(raw)


def nodes(group):
    for node in group["nodes"]:
        yield group["name"], node
    for child in group["node_groups"]:
        yield from nodes(child)


audit = read("docs/evidence/2026-tournament-history-coverage-audit.json")
coverage = next(row for row in audit["results"] if row.get("leagueId") == LEAGUE)
prior_missing = set(coverage["missing"])
archive = audit["sources"]["metadata"]
historical = {row["match_id"]: row for row in read(archive["file"], archive["sha256"])["rows"]
              if str(row["leagueid"]) == LEAGUE}
calendar = audit["sources"]["calendar"]
calendar_stages = {stage["id"]: stage for stage in read(calendar["file"], calendar["sha256"])["stages"]
                   if stage["editionId"] == EDITION}
require(set(calendar_stages) == set(STAGES), "Calendar scope differs")

valve_receipt = read(".tools/h3-gqueue-brackets/19239-receipt.json")
require(valve_receipt["file"] == ".tools/h3-gqueue-brackets/19239.json" and valve_receipt["status"] == 200,
        "Unexpected Valve receipt")
valve = read(valve_receipt["file"], valve_receipt["sha256"])
require(str(valve["info"]["league_id"]) == LEAGUE, "Wrong Valve league")
series_by_map = {}
for series in valve["series_infos"]:
    for match_id in series["match_ids"]:
        require(match_id not in series_by_map, f"Duplicate Valve ID {match_id}")
        series_by_map[match_id] = series

open_maps = defaultdict(list)
for row in read(".tools/fissure-universe-ep8-opendota.json")["rows"]:
    open_maps[row["match_id"]].append(row)
require(set(open_maps) == set(historical) and set(series_by_map) - set(open_maps) == set(EXTRAS)
        and prior_missing <= set(open_maps), "Archive and protocol inventory differ")
for match_id, players in open_maps.items():
    first = players[0]
    require(len(players) == 10 and {p["player_slot"] for p in players} == SLOTS
            and len({p["account_id"] for p in players if p["account_id"] is not None
                     and 0 < int(p["account_id"]) < 4294967295}) == 10
            and len({p["hero_id"] for p in players if p["hero_id"] and p["hero_id"] > 0}) == 10,
            f"Incomplete lineup {match_id}")
    require(all(all(row[key] == first[key] for key in FIELDS) for row in players)
            and all(first[key] == historical[match_id][key] for key in ("series_id", "start_time", "duration"))
            and type(first["radiant_win"]) is bool, f"Map protocol conflict {match_id}")

valve_nodes = [item for root in valve["node_groups"] for item in nodes(root)]
team_candidates = {}
matched = []
checked_stages = []
seen_meetings = set()
seen_map_ids = set()
seen_games = set()
for stage_id, (stage_name, group_name) in STAGES.items():
    stage = calendar_stages[stage_id]
    require(stage["name"] == stage_name, f"Unexpected stage label {stage_id}")
    receipt = read(f".tools/fissure-universe-ep8-panda/{stage_id}.json")
    url = f"https://api.pandascore.co/tournaments/{stage_id}/matches?sort=id&per_page=100&page=1"
    require(receipt["url"] == url and receipt["status"] == 200
            and digest(receipt["rawBody"].encode()) == receipt["sha256"], "Unexpected PandaScore receipt")
    matches = json.loads(receipt["rawBody"])
    require(len(matches) < 100 and receipt["total"] in (None, len(matches)), "Incomplete schedule")
    by_durations = defaultdict(list)
    for group, node in valve_nodes:
        if group == group_name:
            played = [row for row in node["matches"] if row["match_id"] not in EXTRAS]
            require(all(row["match_id"] in open_maps for row in played), "Unrecognised Valve node map")
            if played:
                by_durations[tuple(row["duration"] for row in played)].append((node, played))
    stage_maps = []
    skipped = []
    for meeting in matches:
        meeting_id = str(meeting["id"])
        require(str(meeting["tournament_id"]) == stage_id and str(meeting["serie_id"]) == EDITION
                and meeting["videogame"]["slug"] == "dota-2" and meeting_id not in seen_meetings,
                f"Foreign or duplicate meeting {meeting_id}")
        seen_meetings.add(meeting_id)
        played = []
        for game in sorted(meeting["games"], key=lambda g: g["position"]):
            if game["finished"] and game["status"] == "finished" and not game["forfeit"]:
                played.append(game)
            else:
                require(game["forfeit"] or not game["finished"], f"Unclassified game {game['id']}")
                skipped.append(dict(gameId=str(game["id"]), meetingId=meeting_id,
                                    reason="forfeit" if game["forfeit"] else "not_played"))
        if not played:
            continue
        require(meeting["status"] == "finished", f"Meeting not finished {meeting_id}")
        options = by_durations[tuple(game["length"] for game in played)]
        require(len(options) == 1, f"No unique sequence of durations for {meeting_id}")
        node, valve_maps = options[0]
        pair = {node["team_id_1"], node["team_id_2"]}
        panda_teams = {str(team["opponent"]["id"]) for team in meeting["opponents"]}
        require(node["is_completed"] and len(pair) == len(panda_teams) == 2 and 0 not in pair
                and panda_teams <= set(stage["teams"]), f"Invalid opponents or bracket {meeting_id}")
        for team in panda_teams:
            team_candidates.setdefault(team, pair.copy()).intersection_update(pair)
        for game, native in zip(played, valve_maps, strict=True):
            mid = native["match_id"]
            first = open_maps[mid][0]
            series = series_by_map[mid]
            game_id = str(game["id"])
            winner = first["radiant_team_id"] if first["radiant_win"] else first["dire_team_id"]
            delta = int(datetime.fromisoformat(game["begin_at"]).timestamp()) - int(first["start_time"])
            require(mid not in seen_map_ids and game_id not in seen_games
                    and {first["radiant_team_id"], first["dire_team_id"]} == pair
                    and {series["team_id_1"], series["team_id_2"]} == pair
                    and str(node["series_id"]) == str(series["series_id"]) == first["series_id"]
                    and native["winning_team_id"] == winner and native["duration"] == first["duration"]
                    and game["winner_type"] == "Team" and str(game["winner"]["id"]) in panda_teams
                    and abs(delta) < 3600, f"Map conflict {mid}")
            seen_map_ids.add(mid)
            seen_games.add(game_id)
            stage_maps.append(dict(matchId=mid, stageId=stage_id, seriesId=first["series_id"], meetingId=meeting_id,
                                   pandaGameId=game_id, pandaGamePosition=game["position"],
                                   pandaWinnerId=str(game["winner"]["id"]), valveWinnerId=str(winner),
                                   durationSeconds=first["duration"], startDeltaSeconds=delta,
                                   missingInPriorAudit=mid in prior_missing))
    matched.extend(stage_maps)
    checked_stages.append(dict(stageId=stage_id, name=stage_name, maps=len(stage_maps),
                               missingInPriorAudit=sum(x["missingInPriorAudit"] for x in stage_maps),
                               skippedProviderGames=skipped, fetchedAt=receipt["fetchedAt"]))

require(seen_map_ids == set(open_maps) and all(len(ids) == 1 for ids in team_candidates.values()),
        "Unmatched map or ambiguous team")
team_map = {pid: str(next(iter(team_candidates[pid]))) for pid in sorted(team_candidates, key=int)}
require(len(set(team_map.values())) == len(team_map)
        and all(team_map[row["pandaWinnerId"]] == row["valveWinnerId"] for row in matched),
        "Conflicting team or winner mapping")

unmatched = []
for mid in EXTRAS:
    extra = read(f".tools/fissure-universe-ep8-extra-{mid}.json")
    series = series_by_map[mid]
    require(str(extra["match_id"]) == mid and str(extra["leagueid"]) == LEAGUE
            and extra["series_id"] == series["series_id"]
            and {extra["radiant_team_id"], extra["dire_team_id"]} == {series["team_id_1"], series["team_id_2"]}
            and extra["radiant_score"] == extra["dire_score"] == 0, f"Unexpected extra map {mid}")
    players = extra["players"]
    accounts_and_heroes = {str(player["account_id"]): player["hero_id"] for player in players}
    same_players = []
    for row in matched:
        other = open_maps[row["matchId"]]
        delta = int(other[0]["start_time"]) - extra["start_time"]
        heroes = {player["account_id"]: player["hero_id"] for player in other}
        if (0 < delta < extra["duration"] and heroes.keys() == accounts_and_heroes.keys()
                and {other[0]["radiant_team_id"], other[0]["dire_team_id"]} == {series["team_id_1"], series["team_id_2"]}):
            same_players.append(dict(matchId=row["matchId"], startOffsetSeconds=delta,
                                     matchingAccountHeroes=sum(hero > 0 and hero == heroes[account]
                                                               for account, hero in accounts_and_heroes.items())))
    unmatched.append(dict(matchId=mid, seriesId=str(series["series_id"]), durationSeconds=extra["duration"],
                          scoreboard=[0, 0], players=len(players),
                          knownHeroes=sum(bool(p["hero_id"]) for p in players), overlappingMaps=same_players))

local = read(".tools/fissure-universe-ep8-local.json")
local_by_id = {row["id"]: row for row in local["rows"]}
for row in matched:
    state = local_by_id.get(row["matchId"])
    row["localState"] = state
    row["missingLocally"] = state is None
for stage in checked_stages:
    stage["missingLocally"] = sum(row["missingLocally"] for row in matched
                                 if row["stageId"] == stage["stageId"])
print(json.dumps(dict(leagueId=LEAGUE, editionId=EDITION, checkedAt=local["checkedAt"],
                      sources=sources, valveMapCount=len(series_by_map), matchedMapCount=len(matched),
                      openDotaMapCountWithTenSlots=len(open_maps),
                      missingLocallyCount=sum(row["missingLocally"] for row in matched),
                      pandaToValveTeams=team_map,
                      stages=checked_stages, unmatched=unmatched, maps=matched), indent=2))
