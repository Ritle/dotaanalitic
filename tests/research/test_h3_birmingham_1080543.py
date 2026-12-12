import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_birmingham_1080543 import SERIES, select_batch


class BirminghamSeriesBatchTest(unittest.TestCase):
    def test_selected_series_uses_only_headers_with_available_locators(self):
        headers = ['1', '2', '3', '4', '5']
        clocks = ['1', '9']
        group = dict(series=SERIES, newHeaderIds=headers, newClockIds=clocks)
        batch = dict(buildHypothesis='6726', leagueId='19422', window='train', series=[SERIES, 'other'],
                     headerIds=[*headers, '6'], missingHeaderReceipts=['6'], plannedClockIds=[*clocks, '6'])
        previous = dict(nextBirmingham=dict(batches=[batch], seriesPlans={SERIES: group}))
        selected, = select_batch(previous)['batches']
        self.assertEqual(selected['headerIds'], headers)
        self.assertEqual(selected['clockIds'], clocks)
        batch['missingHeaderReceipts'].append(headers[0])
        with self.assertRaisesRegex(ValueError, 'differs from plan'):
            select_batch(previous)
