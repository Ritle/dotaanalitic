import unittest

from historical_bo3_union import insert, review, summarize


class HistoricalUnionTest(unittest.TestCase):
    def test_refuses_duplicate_even_if_identical(self):
        index = {}
        insert(index, "123", True)
        with self.assertRaises(ValueError):
            insert(index, "123", True)

    def test_threshold_rounds_after_pooling(self):
        rows = [dict(edition="1", possible=i < 4, technical=False, bindingIssue=None) for i in range(6)]
        result = summarize(rows)
        self.assertEqual((result["required"], result["fixedPanelGap"]), (5, 1))
        self.assertEqual(result["minimumAdditionalIfAllEligible"], 4)
        self.assertLess((4 + 3) * 5, (6 + 3) * 4)

    def test_archived_scope(self):
        report = review()
        rows = report["rows"]
        self.assertEqual(len({r["meetingId"] for r in rows}), 838)
        self.assertEqual(report["overlap2023"], 156)
        total = report["total"]
        self.assertEqual([total[k] for k in ("editions", "maximum", "required", "fixedPanelGap",
                         "minimumAdditionalIfAllEligible")], [39, 196, 671, 475, 2372])
        self.assertEqual({r["meetingId"] for r in rows if r["technical"]}, {"799044", "974307", "974308"})
        self.assertEqual(sum(r["possible"] for r in rows if r["technical"]), 0)
        self.assertEqual((total["openBindings"], total["openBindingsWithinMaximum"]), (37, 25))
        binding = {r["meetingId"]: r["possible"] for r in rows if r["bindingIssue"]}
        self.assertTrue(binding["1012401"])
        self.assertFalse(binding["830980"])
