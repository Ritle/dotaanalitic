import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools/research"))
from reaudit_bo3_panel import baseline, native_id, summarize


class PanelCeiling(unittest.TestCase):
    def test_overlapping_evidence_removes_only_one_former_candidate(self):
        rows = [{"previouslyPossible": True, "exclusions": ["ledger_map", "archive"]},
                {"previouslyPossible": False, "exclusions": ["ledger_series"]},
                {"previouslyPossible": True, "exclusions": []}]
        self.assertEqual(summarize(rows), {"denominator": 3, "previousMaximum": 2,
                                          "removedOnce": 1, "remainingMaximum": 1})

    def test_unbound_or_simultaneous_candidates_are_not_series_links(self):
        row = {"status": "time_unresolved", "candidates": ["101"]}
        self.assertIsNone(native_id(row))
        row.update(status="matched_candidate", candidates=["101", "102"])
        self.assertIsNone(native_id(row))
        row["parallelBinding"] = {"seriesId": "102"}
        self.assertEqual(native_id(row), "102")

    def test_pending_placement_is_included_in_original_2022_ceiling(self):
        row = {"meetingId": "12", "status": "schedule_bound", "disclosure": "SCOPE_REVIEW"}
        self.assertTrue(baseline(2022, row, set(), set()))
        row["disclosure"] = "ELIMINATION_BEFORE_KNOWN_FINAL"
        self.assertFalse(baseline(2022, row, set(), set()))


if __name__ == "__main__":
    unittest.main()
