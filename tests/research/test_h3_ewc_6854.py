from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_6854 import history_bounds


class ArchivedHistoryBoundsTest(unittest.TestCase):
    def test_keeps_archive_date_as_a_search_hint_and_excludes_late_maps(self):
        us = 10**6
        cutoff = 100000 * us
        archive = 95000 * us

        def replay(mid, start, end, series='earlier'):
            return dict(matchId=mid, startedAtUs=str(start * us), completedAtUs=str(end * us),
                        seriesId=series, players=[])

        target = dict(seriesId='target', startedAtUs=str(cutoff), players=[])
        options = [replay('1', 96000, 97000), replay('2', 90000, 92000), replay('3', 94000, 100000),
                   replay('4', 98000, 99000, series='target'), replay('5', 96000, 98000)]
        result = history_bounds(target, options, {'1', '2', '3', '4'}, archive)
        self.assertEqual(result['afterArchive']['event']['candidateIds'], ['1'])
        self.assertEqual(result['afterArchive']['corpus']['candidateIds'], ['1', '5'])
        self.assertEqual(result['lastDay']['event']['candidateIds'], ['1', '2'])
        self.assertEqual(result['fullLookback']['corpus']['candidateCount'], 3)
        with self.assertRaisesRegex(ValueError, 'postdates'):
            history_bounds(target, options, set(), cutoff)
