from fractions import Fraction
from itertools import combinations
import random
import unittest

from bo3_whole_edition_capacity import (complete_recent, evaluate_combinations, has_link,
                                        overlaps, threshold, unique_index)


def edition(key, played, upper, linked):
    return {"leagueId": str(key), "played": played, "upper": upper, "linked": linked}


class WholeEditionTests(unittest.TestCase):
    def test_denominator_includes_excluded_meetings_and_rounds_up_once(self):
        rows = [edition(1, 53, 45, 43), edition(2, 46, 46, 44),
                edition(3, 10, 7, 7), edition(4, 9, 3, 3), edition(5, 46, 1, 1)]
        out = evaluate_combinations(rows, 100, 2, Fraction(4, 5))
        self.assertEqual(out["bestLinkedAtCoverage"]["linked"], 97)
        candidate = out["leastAdditionalLinks"]
        self.assertEqual((candidate["played"], candidate["upper"], candidate["required"], candidate["minimumMoreLinked"]),
                         (118, 101, 100, 3))
        self.assertEqual(threshold(126, 100, Fraction(4, 5)), 101)

    def test_absolute_floor_and_coverage_and_edition_count_are_independent(self):
        self.assertIsNone(evaluate_combinations([edition(1, 100, 100, 100)], 100, 2, Fraction(4, 5))["leastAdditionalLinks"])
        missing = [edition(1, 50, 50, 50), edition(2, 80, 50, 50)]
        out = evaluate_combinations(missing, 100, 2, Fraction(4, 5))
        self.assertIsNone(out["leastAdditionalLinks"])
        self.assertIsNone(out["bestLinkedAtCoverage"])

    def test_zero_candidate_edition_can_only_help_by_meeting_edition_count(self):
        rows = [edition(1, 100, 100, 100), edition(2, 1, 0, 0), edition(3, 5, 0, 0)]
        out = evaluate_combinations(rows, 100, 2, Fraction(4, 5))
        self.assertEqual(out["leastAdditionalLinks"]["leagueIds"], ("1", "2"))

    def test_compacted_search_matches_exhaustive_subsets(self):
        rng = random.Random(551817)
        q = Fraction(4, 5)
        for _ in range(50):
            entries = []
            for key in range(1, 8):
                den = rng.randint(1, 25)
                upper = rng.randint(0, den)
                entries.append(edition(key, den, upper, rng.randint(0, upper)))
            combinations_all = []
            for k in range(2, len(entries)+1):
                for sub in combinations(entries, k):
                    den, upper, linked = (sum(e[x] for e in sub) for x in ("played", "upper", "linked"))
                    combinations_all.append((den, upper, linked))
            expected_upper = max((u for d,u,n in combinations_all if 5*u >= 4*d), default=None)
            expected_linked = max((n for d,u,n in combinations_all if 5*n >= 4*d), default=None)
            expected_gap = min((max(0, threshold(d, 18, q)-n) for d,u,n in combinations_all if u >= threshold(d,18,q)), default=None)
            found = evaluate_combinations(entries, 18, 2, q)
            self.assertEqual(expected_upper, (found["bestUpperAtCoverage"] or {}).get("upper"))
            self.assertEqual(expected_linked, (found["bestLinkedAtCoverage"] or {}).get("linked"))
            self.assertEqual(expected_gap, (found["leastAdditionalLinks"] or {}).get("minimumMoreLinked"))

    def test_link_requires_complete_unique_numeric_ids(self):
        self.assertTrue(has_link({"seriesId":"11","mapIds":["12","13"]}))
        self.assertFalse(has_link({"seriesId":"11","mapIds":["12","12"]}))
        self.assertFalse(has_link({"seriesId":None,"mapIds":["12","13"]}))

    def test_namespaces_and_duplicate_denominator(self):
        native = {"seriesId":"11","mapIds":["12","13"]}
        matches = {"pandaScoreMeetingIds":{"12"}, "openDotaSeriesIds":{"10"}, "mapIds":{"11"}}
        self.assertFalse(overlaps("10", native, matches))
        matches["mapIds"].add("13")
        self.assertTrue(overlaps("10", native, matches))
        with self.assertRaises(ValueError):
            unique_index([{"meetingId":"1"},{"meetingId":"1"}], "meetingId")

    def test_prior_schedule_must_include_exact_closed_bo3_denominator(self):
        played = {"id": 61, "stage": 4, "format": 3, "status": "finished", "forfeit": False,
                  "beginAt": "2025-11-18T07:00:00Z", "endAt": "2025-11-18T08:00:00Z"}
        staged = {"listed":2, "stages":[{"id":4, "finishedBo3":1}], "finishedBo3":1, "scheduleSources":["pin"]}
        page = {"total":2, "rows":[played, {**played, "id":62, "format":5}], "sources":["pin"]}
        self.assertEqual(complete_recent(page, staged, "2026-11-23T12:42:00.000Z"), {"61"})
        with self.assertRaises(ValueError):
            complete_recent(page, staged, played["endAt"])
