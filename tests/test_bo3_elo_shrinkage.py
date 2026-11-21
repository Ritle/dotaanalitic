import importlib.util
import math
from pathlib import Path
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "tools/research/bo3_elo_shrinkage.py"
spec = importlib.util.spec_from_file_location("bo3_elo_shrinkage", SCRIPT)
model = importlib.util.module_from_spec(spec)
spec.loader.exec_module(model)


class EloShrinkage(unittest.TestCase):
    def test_optimum_edges_and_symmetric_solution(self):
        # At delta 400, a 2:1 win ratio has optimum slope log10(2).
        wins = [{"eloDifference": 400, "teamAWon": y} for y in (True, True, False)]
        self.assertAlmostEqual(model.fit(wins), math.log10(2))
        reversed_sides = [{"eloDifference": -r["eloDifference"], "teamAWon": not r["teamAWon"]} for r in wins]
        self.assertAlmostEqual(model.fit(wins), model.fit(reversed_sides))
        self.assertEqual(model.fit(wins[:1]), 1)
        self.assertEqual(model.fit(wins[-1:]), 0)
        self.assertIsNone(model.fit([]))
        self.assertIsNone(model.fit([{"eloDifference": 0, "teamAWon": True}]))

    def test_overlapping_future_and_current_tournaments_cannot_train_the_target(self):
        def edition(key, first, end, won):
            return {"id": key, "startDay": first, "endExclusive": end, "denominator": 1,
                    "rows": [{"seriesId": key, "eloDifference": 400, "teamAWon": won}]}
        first = edition("prior", "2025-01-01", "2025-01-03", False)
        overlap = edition("overlap", "2025-01-04", "2025-01-15", True)
        equal = edition("equal", "2025-01-06", "2025-01-10", True)
        target = edition("target", "2025-01-10", "2025-01-14", True)
        future = edition("future", "2025-01-16", "2025-01-20", True)
        folds, _ = model.walk([future, target, overlap, equal, first])
        self.assertIsNone(folds[0]["calibrated"])
        tested = next(f for f in folds if f["id"] == "target")
        self.assertEqual(tested["trainingEditions"], ["prior"])
        self.assertEqual(tested["slope"], 0)
        self.assertEqual(tested["calibrated"]["ties"], 1)
        self.assertIsNone(tested["calibrated"]["accuracy"])

    def test_report_has_one_decision_per_series_and_correct_denominators(self):
        report = model.build()
        self.assertFalse(report["independent"] or report["deployable"])
        self.assertEqual((report["denominator"], report["eligible"]), (298, 243))
        folds = report["folds"]
        self.assertEqual([f["trainingSeries"] for f in folds], [0, 28, 63, 101, 139, 152, 201, 209])
        series = [p["seriesId"] for f in folds for p in f["predictions"]]
        self.assertEqual(len(series), len(set(series)))
        self.assertEqual(len(series), report["pooled"]["map"]["n"])
        self.assertEqual((len(series), sum(f["missingInputsOrLabels"] for f in folds)), (215, 55))
        for fold in folds[1:]:
            slope = fold["slope"]
            self.assertTrue(0 <= slope <= 1)
            for r in fold["predictions"]:
                self.assertLessEqual(abs(r["calibrated"] - 0.5), abs(r["map"] - 0.5))


if __name__ == "__main__":
    unittest.main()
