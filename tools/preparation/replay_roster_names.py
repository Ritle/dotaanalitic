"""Read Valve replay names for manual roster review. No HTTP, DB or outcome output."""
import argparse
import bz2
from compression import zstd
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
import unicodedata

from cramjam import snappy
from gem.proto.demo_pb2 import CDemoFileInfo, DEM_FileInfo, DEM_IsCompressed

STEAM_BASE = 76561197960265728
SLOTS = {*range(5), *range(128, 133)}
MAX_INFO = 65536


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def read_footer(stream):
    header = stream.read(16)
    require(len(header) == 16 and header[:8] == b"PBDEMS2\0", "invalid_demo")
    offset = int.from_bytes(header[8:12], "little")
    require(16 <= offset <= 512 * 1024**2, "invalid_file_info_offset")
    remaining = offset - 16
    while remaining:
        block = stream.read(min(remaining, 256 * 1024))
        require(block, "truncated_demo")
        remaining -= len(block)
    data = stream.read(MAX_INFO + 1)
    require(0 < len(data) <= MAX_INFO, "invalid_footer_size")
    return data


def decode_info(data):
    pos = 0

    def uint32():
        nonlocal pos
        value = 0
        for shift in range(0, 35, 7):
            require(pos < len(data), "truncated_frame")
            byte = data[pos]
            pos += 1
            value |= (byte & 127) << shift
            if byte < 128 and value < 2**32:
                return value
        raise ValueError("invalid_frame")

    cmd = uint32()
    require(cmd in (DEM_FileInfo, DEM_FileInfo | DEM_IsCompressed), "unexpected_command")
    uint32()  # tick
    size = uint32()
    require(0 < size <= MAX_INFO and len(data) == pos + size, "invalid_frame_size")
    payload = data[pos:]
    if cmd & DEM_IsCompressed:
        require(0 < snappy.decompress_raw_len(payload) <= MAX_INFO, "invalid_snappy_size")
        payload = bytes(snappy.decompress_raw(payload))
    return CDemoFileInfo.FromString(payload).game_info.dota


def verify_names(proof, data):
    require(proof["policyVersion"] == "valve-map-participants-v1" and
            proof["scope"] == "retrospective_map_participation", "wrong_receipt")
    keys = ("matchId", "leagueId", "startedAt", "radiantTeamId", "direTeamId", "players")
    projection = {key: proof[key] for key in keys}
    digest = sha256(json.dumps(projection, separators=(",", ":")).encode()).hexdigest()
    require(digest == proof["projectionSha256"], "participant_digest")
    started, fetched = proof["startedAt"], proof["fetchedAt"]
    for stamp in (started, fetched):
        require(isinstance(stamp, str) and stamp.endswith("Z"), "invalid_time")
    require(datetime.fromisoformat(started) <= datetime.fromisoformat(fetched)
            <= datetime.now(timezone.utc), "invalid_time")
    require(re.fullmatch("[0-9a-f]{64}", proof["payloadSha256"]), "invalid_source_digest")
    info = decode_info(data)
    for key, actual in (("matchId", info.match_id), ("leagueId", info.leagueid),
                        ("radiantTeamId", info.radiant_team_id), ("direTeamId", info.dire_team_id)):
        require(actual > 0 and str(actual) == proof[key], "map_or_team_mismatch")
    require(info.radiant_team_id != info.dire_team_id, "duplicate_team")
    require(len(info.player_info) == len(proof["players"]) == 10, "incomplete_five")
    names = {}
    for p in info.player_info:
        account = p.steamid - STEAM_BASE
        require(not p.is_fake_client and 0 < account < 4294967295 and p.game_team in (2, 3)
                and account not in names, "invalid_replay_account")
        label = p.player_name.strip()
        if len(label) > 120 or any(unicodedata.category(c) in ("Cc", "Cf") for c in label):
            label = ""
        names[account] = (p.game_team - 2, label or None)
    slots = set()
    rows = []
    for p in proof["players"]:
        slot = p["playerSlot"]
        require(type(slot) is int and slot in SLOTS and slot not in slots, "invalid_slot")
        slots.add(slot)
        account = p["accountId"]
        require(isinstance(account, str) and re.fullmatch(r"[1-9][0-9]{0,9}", account)
                and int(account) in names, "account_mismatch")
        side, name = names.pop(int(account))
        require(type(p["teamNumber"]) is int and side == p["teamNumber"] == int(slot >= 128),
                "side_mismatch")
        rows.append({"playerSlot": slot, "accountId": account, "replayName": name})
    return {"scope": "roster_review_only", "matchId": proof["matchId"], "leagueId": proof["leagueId"],
            "startedAt": proof["startedAt"], "mapFetchedAt": proof["fetchedAt"],
            "mapPayloadSha256": proof["payloadSha256"], "participantsSha256": digest,
            "fileInfoSha256": sha256(data).hexdigest(),
            "players": sorted(rows, key=lambda row: row["playerSlot"])}


def review(receipt, replay, *, file_info=False):
    require(receipt.is_file() and receipt.stat().st_size <= 65536, "invalid_receipt_size")
    proof = json.loads(receipt.read_bytes())
    require(replay.is_file() and replay.stat().st_size <= 512 * 1024**2, "invalid_demo_size")
    with replay.open("rb") as stream:
        magic = stream.peek(4)[:4]
        if file_info:
            footer = stream.read(MAX_INFO + 1)
            require(0 < len(footer) <= MAX_INFO, "invalid_footer_size")
        elif magic == b"\x28\xb5\x2f\xfd":
            with zstd.open(stream, "rb", options={zstd.DecompressionParameter.window_log_max: 23}) as demo:
                footer = read_footer(demo)
        elif magic.startswith(b"BZh"):
            with bz2.open(stream, "rb") as demo:
                footer = read_footer(demo)
        else:
            footer = read_footer(stream)
    report = verify_names(proof, footer)
    report["inputKind"] = "file_info_only" if file_info else "demo"
    report["checkedAt"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return report


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("receipt", type=Path)
    cli.add_argument("replay", type=Path)
    cli.add_argument("--file-info", action="store_true", help="Read an extracted DEM_FileInfo frame only")
    args = cli.parse_args()
    try:
        result = review(args.receipt, args.replay, file_info=args.file_info)
    except Exception as exc:
        reason = str(exc) if type(exc) is ValueError and re.fullmatch("[a-z_]+", str(exc)) else "invalid_input"
        sys.exit(f"Не удалось сверить реплей и карту Valve ({reason}).")
    print(json.dumps(result, ensure_ascii=False))
