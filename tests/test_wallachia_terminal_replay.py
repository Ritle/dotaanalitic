"""Independent replay of the frozen terminal figures from provider bytes and registered inputs."""
import gzip
import hashlib
import json
import math
from pathlib import Path
import unittest

E = Path(__file__).resolve().parents[1] / "docs/evidence"


class TerminalReplay(unittest.TestCase):
    def test_scores_from_native_winners_and_fixed_elo(self):
        self.check_scores("s3-09-wallachia-bo3-", 270, 111, midpoint=False)

    def test_registered_midpoint_scores_from_all_four_editions(self):
        self.check_scores("s3-09-four-edition-bo3-", 251, 104, midpoint=True)

    def check_scores(self, prefix, expected_maps, expected_series, midpoint):
        reg_bytes = (E / (prefix + "registration.json")).read_bytes()
        reg = json.loads(reg_bytes)
        archive = (E / (prefix + "outcome-sources.json.gz")).read_bytes()
        report = json.loads((E / (prefix + "terminal-assessment.json")).read_bytes())
        self.assertEqual(hashlib.sha256(reg_bytes).hexdigest(), report["registrationSha256"])
        self.assertEqual(hashlib.sha256(archive).hexdigest(), report["outcomeSourcesSha256"])
        sources = json.loads(gzip.decompress(archive))["records"]
        od = {}
        valve = {}
        for record in sources:
            self.assertEqual(hashlib.sha256(record["content"].encode()).hexdigest(), record["sha256"])
            data = json.loads(record["content"])
            if record["provider"] == "opendota":
                od.update((m["match_id"], m) for m in data["rows"])
            else:
                groups = list(data["node_groups"])
                while groups:
                    group = groups.pop()
                    groups.extend(group["node_groups"])
                    for node in group["nodes"]:
                        if node["is_completed"] and node["node_type"] == 2:
                            valve[str(node["series_id"])] = {str(m["match_id"]): str(m["winning_team_id"]) for m in node["matches"]}
        measured = []
        for row in reg["rows"]:
            if not row["included"]:
                continue
            wins = []
            for map_id in row["mapIds"]:
                m = od[map_id]
                winner = m["radiant_team_id"] if m["radiant_win"] else m["dire_team_id"]
                self.assertEqual(winner, valve[row["seriesId"]][map_id])
                wins.append(winner)
            self.assertEqual(set(row["mapIds"]), set(valve[row["seriesId"]]))
            p = 1 / (1 + 10 ** (-row["eloDifference"] / 400))
            series_p = p**3 + 3*p*p*(1-p)
            if midpoint:
                series_p = (p + series_p) / 2
                self.assertAlmostEqual(series_p, row["probabilities"]["candidate"])
            measured.append((wins.count(row["teamAId"]) == 2, series_p, p))
        self.assertEqual((len(od), len(measured)), (expected_maps, expected_series))
        for key, probs in (("model", [r[1] for r in measured]), ("map", [r[2] for r in measured]),
                           ("constant", [0.5]*len(measured))):
            ys = [r[0] for r in measured]
            observed = report["assessment"][key]
            n = len(ys)
            self.assertEqual(observed["correct"], sum(p != 0.5 and (p > 0.5) == y for p, y in zip(probs, ys)))
            self.assertAlmostEqual(observed["brier"], sum((p-y)**2 for p, y in zip(probs, ys))/n)
            self.assertAlmostEqual(observed["logLoss"], -sum(math.log(p if y else 1-p) for p, y in zip(probs, ys))/n)
            gaps = [0.0]*5
            for p, y in zip(probs, ys):
                gaps[min(4, int(p*5))] += p-y
            self.assertAlmostEqual(observed["ece"], sum(map(abs, gaps))/n)
            self.assertAlmostEqual(observed["absoluteMeanBias"], abs(sum(probs) - sum(ys))/n)
        self.assertEqual(report["assessment"]["passed"], all(report["assessment"]["checks"].values()))


if __name__ == "__main__":
    unittest.main()
