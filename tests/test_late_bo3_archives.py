import sys
import gzip
import json
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools/research"))
from bo3_archive_routes import routes
from late_bo3_archives import records, run


class ArchiveEvidence(unittest.TestCase):
    def test_metadata_and_repeated_map_label_count_one_series(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            grid = {"grid": {"nodes": [], "infos": [{"seriesId": "123456", "maps": ["3000000000"]}]},
                    "rawSha256": "1" * 64, "fetchedAt": "2026-11-26T00:00:00Z"}
            (root / "fixture-grid-13994.json").write_text(json.dumps(grid))
            label = json.dumps({"match_id": "3000000000", "radiant_win": False}).encode()
            (root / "match.json.gz").write_bytes(gzip.compress(label))
            (root / "copy.json").write_bytes(label)
            row = {"editionId": "13994", "meetingId": "500000", "seriesId": "123456",
                   "mapIds": ["3000000000"], "status": "no_recorded_overlap"}
            result = run({"rows": [row]}, {"files": []}, [root])
            self.assertEqual(len(result["sources"]), 1)
            self.assertEqual(result["editions"][0]["remainingMaximum"], 0)
            self.assertEqual(result["editions"][0]["newWinnerFieldHits"], ["500000"])

    def test_outcome_must_belong_to_identified_record(self):
        hits, review = set(), set()
        records([{"match_id": 123, "radiant_win": False}, {"match_id": 124, "winner_id": 0},
                 {"match_id": 124, "games": [{"winner_id": 7}]}, {"series_id": 123, "win": 5},
                 {"rawBody": '{"series_id": 456, "winning_team_id": 8}'}],
                {("map", "123"), ("map", "124"), ("series", "456")}, hits, review)
        self.assertEqual(hits, {("map", "123", "radiantwin"), ("series", "456", "winningteamid")})
        self.assertFalse(review)

    def test_edges_require_unique_continuing_team_and_reciprocal_parent(self):
        a = {"node": 1, "series": 20, "win": 2, "loss": 3, "parents": []}
        b = {"node": 2, "series": 21, "win": 0, "loss": 0, "parents": [1]}
        c = dict(b, node=3, series=22)
        pairs = {"20": {"a", "b"}, "21": {"a", "c"}, "22": {"b", "c"}}
        evidence = routes([a, b, c], pairs, {"20"})
        self.assertEqual([x["route"] for x in evidence["20"]], ["win", "loss"])
        self.assertFalse(routes([a, dict(b, parents=[]), c], dict(pairs, **{"22": {"a", "b"}}), {"20"}))
        with self.assertRaises(ValueError):
            routes([a, b, c], dict(pairs, **{"22": {"a", "c"}}), {"20"})


if __name__ == "__main__":
    unittest.main()
