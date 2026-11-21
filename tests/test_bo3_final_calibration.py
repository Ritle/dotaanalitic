import json
import math
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools/research"))
import bo3_final_calibration as calibration


class FinalCalibration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.direct = calibration.load("s3-09-bo3-final-direct-quality", calibration.DIRECT)
        reference = calibration.load("s3-09-bo3-elo-shrinkage", calibration.REFERENCE)
        cls.editions = calibration.editions_for_walk(cls.direct, reference)
        cls.report = json.loads(calibration.OUTPUT.read_bytes())

    def test_windows_and_frozen_inputs_reconcile(self):
        source = {r["seriesId"]: r for r in self.direct["rows"]}
        seen = set()
        for fold in self.report["folds"]:
            earlier = [e for e in self.editions if e["endExclusive"] < fold["startDay"]]
            self.assertEqual(set(fold["trainingEditions"]), {e["id"] for e in earlier})
            self.assertEqual(fold["trainingSeries"], sum(len(e["rows"]) for e in earlier))
            for r in fold["predictions"]:
                series = r["seriesId"]
                self.assertNotIn(series, seen)
                seen.add(series)
                self.assertEqual(r["featureSha256"], source[series]["featureSha256"])
                self.assertEqual(fold["id"], source[series]["edition"])
                self.assertAlmostEqual(r["map"], source[series]["probability"])
        self.assertEqual(seen, set(source))
        warmup = self.report["folds"][0]
        self.assertEqual((warmup["eligible"], warmup["predictions"]), (28, []))
        self.assertEqual((self.report["evaluated"], self.report["denominator"]), (215, 268))

    def test_reversing_all_test_labels_leaves_each_target_prediction_fixed(self):
        for target in self.editions[1:]:
            changed = [{**e, "rows": [{**r, "teamAWon": not r["teamAWon"]} for r in e["rows"]]}
                       if e["id"] == target["id"] else e for e in self.editions]
            folds, _ = calibration.walk(changed)
            revised = next(f for f in folds if f["id"] == target["id"])
            original = next(f for f in self.report["folds"] if f["id"] == target["id"])
            self.assertEqual(revised["slope"], original["slope"])
            self.assertEqual([r["calibrated"] for r in revised["predictions"]],
                             [r["calibrated"] for r in original["predictions"]])

    def test_pooled_scores_and_constant_baseline(self):
        predictions = [r for f in self.report["folds"] for r in f["predictions"]]
        for key in ("map", "calibrated", "constant"):
            values = [(0.5 if key == "constant" else r[key], r["teamAWon"]) for r in predictions]
            stats = self.report["pooled"][key]
            self.assertAlmostEqual(stats["brier"], sum((p-y)**2 for p,y in values) / len(values))
            self.assertAlmostEqual(stats["logLoss"], -sum(math.log(p if y else 1-p) for p,y in values) / len(values))
        self.assertEqual(self.report["pooled"]["constant"]["ties"], len(predictions))
        self.assertIsNone(self.report["pooled"]["constant"]["accuracy"])
        self.assertFalse(self.report["independent"] or self.report["activated"])
