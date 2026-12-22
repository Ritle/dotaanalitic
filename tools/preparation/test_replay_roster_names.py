"""Synthetic fixtures only. Run with Python 3.14 and the gem-dota environment."""
from compression import zstd
import bz2
from hashlib import sha256
import json
from pathlib import Path
import tempfile
import unittest

from cramjam import snappy
from gem.proto.demo_pb2 import CDemoFileInfo
from replay_roster_names import STEAM_BASE, review, verify_names


def varint(number):
    if number < 128:
        return bytes([number])
    return bytes([128 | (number & 127)]) + varint(number >> 7)


class RosterNames(unittest.TestCase):
    def setUp(self):
        self.info = CDemoFileInfo()
        game = self.info.game_info.dota
        game.match_id, game.leagueid = 111, 222
        game.radiant_team_id, game.dire_team_id = 333, 444
        game.game_winner = 2
        players = []
        for i in range(10):
            side = i // 5
            players.append(dict(playerSlot=128 * side + i % 5, accountId=str(55 + i), teamNumber=side))
        # Replay order is intentionally unrelated to the map slot.
        for p in reversed(players):
            game.player_info.add(player_name="  Игрок " + p["accountId"] + " ",
                                 steamid=STEAM_BASE + int(p["accountId"]), game_team=2 + p["teamNumber"])
        base = dict(matchId="111", leagueId="222", startedAt="2026-01-01T10:00:00.000Z",
                    radiantTeamId="333", direTeamId="444", players=players)
        digest = sha256(json.dumps(base, separators=(",", ":")).encode()).hexdigest()
        self.proof = dict(**base, policyVersion="valve-map-participants-v1", scope="retrospective_map_participation",
                          fetchedAt="2026-01-02T00:00:00.000Z", payloadSha256="a"*64, projectionSha256=digest)

    def frame(self, compressed=True):
        body = self.info.SerializeToString()
        if compressed:
            body = bytes(snappy.compress_raw(body))
        return varint(66 if compressed else 2) + varint(1234) + varint(len(body)) + body

    def test_reads_demos_and_frames_without_exporting_results(self):
        with tempfile.TemporaryDirectory() as root:
            receipt, replay = Path(root) / "map.json", Path(root) / "demo.dem.bz2"
            receipt.write_text(json.dumps(self.proof), encoding="utf-8")
            for encode in (bytes, zstd.compress, bz2.compress):
                offset = 300000
                frame = self.frame(encode is not bytes)
                demo = b"PBDEMS2\0" + offset.to_bytes(4, "little") + bytes(offset - 12) + frame
                replay.write_bytes(encode(demo))
                report = review(receipt, replay)
                self.assertEqual(report["inputKind"], "demo")
                replay.write_bytes(frame)
                extracted = review(receipt, replay, file_info=True)
                self.assertEqual(extracted["inputKind"], "file_info_only")
                self.assertEqual(report["fileInfoSha256"], extracted["fileInfoSha256"])
                self.assertEqual(report["scope"], "roster_review_only")
                self.assertEqual(len(report["players"]), 10)
                self.assertEqual(report["players"][5], dict(playerSlot=128, accountId="60", replayName="Игрок 60"))
                self.assertNotIn("winner", json.dumps(report).lower())

    def test_mismatch_and_changed_receipt_fail_closed(self):
        game = self.info.game_info.dota
        for key in ("match_id", "leagueid", "radiant_team_id", "dire_team_id"):
            old = getattr(game, key)
            setattr(game, key, old + 1)
            with self.assertRaisesRegex(ValueError, "map_or_team_mismatch"):
                verify_names(self.proof, self.frame())
            setattr(game, key, old)
        self.proof["players"][0]["playerSlot"] = 128
        with self.assertRaisesRegex(ValueError, "participant_digest"):
            verify_names(self.proof, self.frame())

    def test_identity_conflicts(self):
        game = self.info.game_info.dota
        player = game.player_info[0]
        for key, value in (("game_team", 2), ("is_fake_client", True), ("steamid", STEAM_BASE + 100),
                           ("steamid", game.player_info[1].steamid)):
            old = getattr(player, key)
            setattr(player, key, value)
            with self.assertRaises(ValueError):
                verify_names(self.proof, self.frame())
            setattr(player, key, old)
        del game.player_info[-1]
        with self.assertRaisesRegex(ValueError, "incomplete_five"):
            verify_names(self.proof, self.frame())

    def test_empty_or_unsafe_names_stay_unknown(self):
        for name in ("   ", "a\nb", "a\u202eb", "x" * 121):
            self.info.game_info.dota.player_info[0].player_name = name
            self.assertIsNone(verify_names(self.proof, self.frame())["players"][-1]["replayName"])

    def test_invalid_framing(self):
        for raw in (b"", b"\x80" * 6, b"\x01\0\0", self.frame()[:-1], self.frame() + b"\0"):
            with self.assertRaises(ValueError):
                verify_names(self.proof, raw)

    def test_rejects_receipt_from_before_the_map(self):
        self.proof["fetchedAt"] = "2025-01-02T00:00:00.000Z"
        with self.assertRaisesRegex(ValueError, "invalid_time"):
            verify_names(self.proof, self.frame())


if __name__ == "__main__":
    unittest.main()
