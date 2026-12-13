import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_1118588 import BUILD, SERIES, frozen_batch


class FrozenEwcSeriesTest(unittest.TestCase):
    def test_requires_exact_replays_and_history_for_the_calibration_series(self):
        key = json.dumps(['opendota', SERIES])
        queue = dict(series={key: dict(window='calibration')})
        group = dict(series=key, targets=['1', '2'], historyToVerify={'1': '3', '2': '4'})
        batch = dict(buildHypothesis=BUILD, batch=[group], headerIds=['1', '2'], clockIds=['3', '4'])
        previous = dict(nextBatch=batch, nextReplayLocators={'1': {}, '2': {}})
        self.assertEqual(frozen_batch(previous, queue), batch)

        with self.assertRaisesRegex(ValueError, 'request changed'):
            frozen_batch(dict(previous, nextReplayLocators={'1': {}, '5': {}}), queue)
        with self.assertRaisesRegex(ValueError, 'request changed'):
            frozen_batch(dict(previous, nextBatch=dict(batch, clockIds=['3', '3'])), queue)
        with self.assertRaisesRegex(ValueError, 'request changed'):
            frozen_batch(previous, dict(series={key: dict(window='validation')}))
