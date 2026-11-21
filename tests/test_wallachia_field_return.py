import copy
import importlib.util
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("returned", ROOT / "tools/research/review-wallachia-returned-fields.py")
returned = importlib.util.module_from_spec(spec)
spec.loader.exec_module(returned)


class ReceiptHandoff(unittest.TestCase):
    def test_result_separates_ratings_conservative_holds_and_prior_exclusions(self):
        r = json.loads((returned.E / "s3-09-wallachia-returned-field-review.json").read_bytes())
        self.assertEqual((r["inputReady"], r["afterProvisionalHolds"], r["required"], r["denominator"]),
                         (113, 108, 111, 138))
        self.assertTrue(set(r["alreadyExposedSeries"]).isdisjoint(r["provisionalReadySeries"]))
        self.assertEqual((len(r["alreadyExposedSeries"]), len(r["provisionalReadySeries"])), (3, 5))
        self.assertEqual(r["inputReady"] - len(r["provisionalReadySeries"]), r["afterProvisionalHolds"])
        self.assertNotIn("955857", r["provisionalTokens"])
        self.assertEqual(r["inferredPandaLinks"]["1138814"]["nativeSeries"], "955857")
        self.assertFalse(r["registered"] or r["globalInventoryComplete"] or r["targetSeriesScored"])

    def test_duplicate_or_unreproduced_context_cannot_pass(self):
        # Synthetic inventory exercises the validator independently of remote Git refs or the old PC.
        manifest = {"maps": ["12345678"], "openDotaSeries": [], "pandaScoreMeetings": []}
        old, new = [], []
        for i in range(85):
            path = "docs/sample-" + str(i)
            old.append({"path": "dotaanalitic/" + path, "sha256": "a" * 64, "maps": ["12345678"]})
            new.append({"path": path, "sha256": "a" * 64, "hashPinned": True, "missingExpected": [],
                        "contexts": {"12345678/map_id/exact": 1}})
        first = {"manifestSha256": returned.TARGET_SHA, "hits": old, "unread": []}
        fields = {"format": "wallachia-fields-screen-v1", "firstReportSha256": returned.FIRST_SHA,
                  "manifestSha256": returned.TARGET_SHA, "counts": {"textFiles": 85}, "hits": new, "unread": []}
        self.assertEqual(len(returned.validate(first, fields, manifest)), 85)
        for diff in ({"path": new[1]["path"]}, {"sha256": "b"*64}, {"contexts": {}}, {"missingExpected": ["12345678"]}):
            changed = copy.deepcopy(fields)
            changed["hits"][0].update(diff)
            with self.assertRaises(ValueError):
                returned.validate(first, changed, manifest)


if __name__ == "__main__":
    unittest.main()
