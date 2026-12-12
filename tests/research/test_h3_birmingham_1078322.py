import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_birmingham_1078322 import HISTORY, SERIES, TARGET, follow_up_event


class BirminghamFollowUpTest(unittest.TestCase):
    def test_follow_up_limits_requests_to_the_planned_clock_without_headers(self):
        group = dict(series=SERIES, pending=[TARGET], historyToVerify={TARGET: HISTORY},
                     newHeaderIds=[], newClockIds=[HISTORY])
        prior = dict(nextBirmingham=dict(
            batches=[dict(leagueId='19422', window='train', buildHypothesis='6725', series=[SERIES])],
            seriesPlans={SERIES: group},
        ))
        batch, = follow_up_event(prior)['batches']
        self.assertEqual(batch['clockIds'], [HISTORY])
        self.assertEqual(batch['headerIds'], [])
        group['historyToVerify'][TARGET] = '8740715038'
        with self.assertRaisesRegex(ValueError, 'differs from plan'):
            follow_up_event(prior)
