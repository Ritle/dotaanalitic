"""Run from the repo root with gem-dota==0.15.0 and both decompressed Valve demos."""
import bz2
import hashlib
import json
from pathlib import Path

from gem.parser import ReplayParser

CACHE = Path(".tools")
EVIDENCE = Path("docs/evidence")
PAIRS = (("8794774527", "8794796825"), ("8796201169", "8796216709"))


def read(path):
    return json.loads(path.read_bytes())


def require(condition, message):
    if not condition:
        raise ValueError(message)


def review(earlier, later, pinned, published):
    source = CACHE / f"essence-{earlier}.dem"
    with source.with_suffix(".dem.bz2").open("rb") as archive:
        require(hashlib.file_digest(archive, "sha256").hexdigest() == pinned["demoSha256"],
                "Unexpected compressed demo")

    with bz2.open(source.with_suffix(".dem.bz2")) as archive, source.open("rb") as demo:
        require(hashlib.file_digest(archive, "sha256").digest() ==
                hashlib.file_digest(demo, "sha256").digest(), "Unexpected decompressed demo")
    parser = ReplayParser(source)
    missing, = pinned["unverified"]
    target = missing["accountId"]
    connections, heroes, indices, teams = set(), set(), set(), set()

    def observe(entity, operation):
        for index in range(10):
            base = f"m_vecPlayerData.{index:04d}."
            if entity.get_uint64(base + "m_iPlayerSteamID") != 76561197960265728 + int(target):
                continue
            indices.add(index)
            for values, field in (
                (connections, base + "m_iConnectionState"),
                (teams, base + "m_iPlayerTeam"),
                (heroes, f"m_vecPlayerTeamData.{index:04d}.m_nSelectedHeroID"),
            ):
                value = entity.get_int32(field)
                if value is not None:
                    values.add(value)

    parser._on_entity_filtered(observe, class_names=("CDOTA_PlayerResource",))
    parser.parse()
    require(str(parser.match_id) == earlier and parser.post_game_tick is not None
            and parser.parse_error is None, "Incomplete replay")
    require(len(indices) == len(teams) == 1 and 2 in connections and heroes == {0},
            "Unexpected target account or hero evidence")

    def protocol(mid):
        data = read(CACHE / "1win-essence-i-player-protocols" / f"{mid}-od.json")["data"]
        require(str(data["match_id"]) == mid and str(data["leagueid"]) == "19656", "Wrong protocol")
        return data

    first, second = protocol(earlier), protocol(later)
    lineups = [{p["account_id"]: (p["hero_id"], p["player_slot"]) for p in d["players"]}
               for d in (first, second)]
    old, new = lineups
    require(len(old) == 10 and old.keys() == new.keys() and first["series_id"] == second["series_id"]
            and first["start_time"] < second["start_time"] < first["start_time"] + first["duration"]
            and first["radiant_score"] == first["dire_score"] == 0
            and second["radiant_score"] + second["dire_score"] > 0
            and all(old[a][0] == new[a][0] and old[a][0] > 0 for a in old if a != target)
            and old[target] == (0, missing["openDotaSlot"]) and new[target][0] > 0
            and all((old[a][1] < 128) == (new[a][1] < 128) for a in old)
            and earlier not in published and set(published[later]) == set(new), "Map comparison differs")
    return dict(matchId=earlier, seriesId=str(first["series_id"]), accountId=target,
                playerResourceIndex=indices.pop(), gameTeam=teams.pop(), connectionStates=sorted(connections),
                observedSelectedHeroIds=sorted(heroes), postGameTick=parser.post_game_tick,
                laterMatchId=later, laterStartOffsetSeconds=second["start_time"]-first["start_time"],
                laterSlot=new[target][1], laterScore=[second["radiant_score"], second["dire_score"]], laterHeroId=new[target][0])


if __name__ == "__main__":
    cross = read(EVIDENCE / "1win-essence-i-replay-crosscheck.json")
    pinned = {m["matchId"]: m for m in cross["maps"]}
    published = {m["matchId"]: m["accounts"] for stage in
                 read(Path("packages/db/src/reviewed-essence-i-stages.json")) for m in stage["maps"]}
    print(json.dumps(dict(parser="gem-dota==0.15.0", leagueId="19656",
                          maps=[review(a, b, pinned[a], published) for a, b in PAIRS]), indent=2))
