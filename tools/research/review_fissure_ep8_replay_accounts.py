"""Verify one FISSURE Episode 8 recovery map with gem-dota==0.15.0."""
import argparse
import bz2
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path

from gem.binary.stream import DemoStream
from gem.parser import ReplayParser
from gem.proto.demo_pb2 import CDemoFileInfo, DEM_FileInfo
from gem.proto.dota_match_metadata_pb2 import CDOTAMatchMetadataFile

CACHE = Path(".tools")
INVENTORY = Path("docs/evidence/fissure-universe-ep8-stage-review.json")
HEROES = CACHE / "dl30-enrich-receipts/heroes.json"
BASE_STEAM = 76561197960265728
SLOTS = {*range(5), *range(128, 133)}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def review(match_id, observed_at):
    base = CACHE / f"fissure-ep8-{match_id}"
    archive = base.with_suffix(".dem.bz2").read_bytes()
    demo = bz2.decompress(archive)
    with DemoStream(demo) as stream:
        file_info = next(CDemoFileInfo.FromString(data).game_info.dota for _, kind, data in stream
                         if kind == DEM_FileInfo)
    metadata_path = base.with_suffix(".meta.bz2")
    meta_bytes = metadata_path.read_bytes()
    meta = CDOTAMatchMetadataFile.FromString(bz2.decompress(meta_bytes))
    receipts = CACHE / f"fissure-ep8-replay-{match_id}-od.json"
    od_bytes = receipts.read_bytes()
    od = json.loads(od_bytes)
    inventory_bytes = INVENTORY.read_bytes()
    inventory = json.loads(inventory_bytes)
    [target] = [row for row in inventory["maps"] if row["matchId"] == match_id and row["missingLocally"]]
    require(int(match_id) == file_info.match_id == meta.match_id == od["match_id"], "Wrong match ID")
    require(str(file_info.leagueid) == str(od["leagueid"]) == inventory["leagueId"], "Wrong league")
    require(str(od["series_id"]) == target["seriesId"] and od["duration"] == target["durationSeconds"],
            "Unexpected match duration or series")
    require((file_info.radiant_team_id, file_info.dire_team_id) == (od["radiant_team_id"], od["dire_team_id"])
            and file_info.game_winner == (2 if od["radiant_win"] else 3), "Valve team or result conflict")
    winner_id = od["radiant_team_id"] if od["radiant_win"] else od["dire_team_id"]
    require(str(winner_id) == target["valveWinnerId"], "Unexpected winner")
    native_slots = [p.player_slot for t in meta.metadata.teams for p in t.players if p.HasField("player_slot")]
    require(len(native_slots) == 10 and set(native_slots) == SLOTS, "Incomplete Valve slot list")
    heroes = {hero["id"]: hero["name"] for hero in json.loads(HEROES.read_bytes())["data"]}
    players = {p.steamid-BASE_STEAM: p for p in file_info.player_info if not p.is_fake_client}
    od_players = {p["account_id"]: p for p in od["players"]}
    require(len(players) == len(file_info.player_info) == len(od_players) == 10
            and set(players) == set(od_players), "Missing or conflicting Valve accounts")
    require({p["player_slot"] for p in od_players.values()} == SLOTS, "OpenDota slot set differs")
    for account, p in od_players.items():
        native = players[account]
        require(native.game_team == (2 if p["player_slot"] < 128 else 3)
                and native.hero_name == heroes[p["hero_id"]], f"Hero or side conflict for {account}")

    snapshots = {}
    parser = ReplayParser(demo)

    def capture(tick):
        resource = parser.entity_manager.find_by_class_name("CDOTA_PlayerResource")
        slots = {}
        for index in range(30):
            account = (resource.get_uint64(f"m_vecPlayerData.{index:04d}.m_iPlayerSteamID") or 0) - BASE_STEAM
            if account not in od_players:
                continue
            team = resource.get_int32(f"m_vecPlayerData.{index:04d}.m_iPlayerTeam")
            slot = resource.get_int32(f"m_vecPlayerTeamData.{index:04d}.m_iTeamSlot")
            hero = resource.get_int32(f"m_vecPlayerTeamData.{index:04d}.m_nSelectedHeroID")
            if team in (2, 3) and slot is not None and 0 <= slot < 5 and hero is not None and hero > 0:
                require(account not in slots, f"Duplicate resource account {account}")
                slots[account] = (slot + (128 if team == 3 else 0), hero)
        snapshots[tick] = slots

    parser.on_game_end(capture)
    parser.parse()
    require(parser.parse_error is None and parser.post_game_tick in snapshots, "Incomplete replay stream")
    final_slots = snapshots[parser.post_game_tick]
    expected = {account: (p["player_slot"], p["hero_id"]) for account, p in od_players.items()}
    require(final_slots == expected, f"Valve player resource slots differ: {final_slots!r} != {expected!r}")

    def iso(seconds):
        return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")

    return dict(matchId=match_id, stageId=target["stageId"], reviewedAt=observed_at, postGameTick=parser.post_game_tick,
                startedAt=iso(od["start_time"]), endedAt=iso(od["start_time"]+od["duration"]),
                openDotaSha256=hashlib.sha256(od_bytes).hexdigest(),
                inventorySha256=hashlib.sha256(inventory_bytes).hexdigest(),
                demoSha256=hashlib.sha256(archive).hexdigest(), metadataSha256=hashlib.sha256(meta_bytes).hexdigest(),
                replayUrl=od["replay_url"], slots=[dict(slot=slot, accountId=str(account), heroId=hero)
                                                 for account, (slot, hero) in sorted(expected.items(), key=lambda item:item[1][0])])


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("match_id", choices=("8662289349", "8664494173", "8673681713"))
    cli.add_argument("observed_at")
    args = cli.parse_args()
    require(datetime.fromisoformat(args.observed_at).utcoffset() == timezone.utc.utcoffset(None), "Use UTC")
    print(json.dumps(review(args.match_id, args.observed_at), indent=2))
