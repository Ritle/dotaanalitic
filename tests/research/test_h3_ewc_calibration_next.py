import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_ewc_calibration_next import BUILD, LEAGUE, SERIES, follow_up
from review_h3_first_batches import needed_clocks


class EwcFollowUpTest(unittest.TestCase):
    def setUp(self):
        self.batch = dict(
            buildHypothesis=BUILD, headerIds=['1', '2', '3', '4', '5', '6'], clockIds=['5', '6'],
            batch=[dict(series=json.dumps(['opendota', sid]), historyToVerify=links)
                   for sid, links in zip(SERIES, ({'1': '5'}, {'2': '5'}, {'3': '6'}))],
        )
        self.event = dict(window='calibration', providerLeagueId=LEAGUE,
                          batches=[self.batch, dict(buildHypothesis='6854')])

    def test_selects_first_pinned_calibration_batch(self):
        frozen = dict(scope='exposed_development_only', events=[dict(window='validation')])
        queue, batch = follow_up(dict(nextRequestPlan=self.event), frozen)
        self.assertEqual(queue['scope'], frozen['scope'])
        self.assertEqual(queue['events'][0]['batches'], [self.batch])
        self.assertEqual(batch, self.batch)
        with self.assertRaisesRegex(ValueError, 'differs from plan'):
            follow_up(dict(nextRequestPlan=dict(self.event, window='validation')), frozen)
        with self.assertRaisesRegex(ValueError, 'differs from plan'):
            repeated = dict(self.batch, headerIds=[*self.batch['headerIds'], '1'])
            follow_up(dict(nextRequestPlan=dict(self.event, batches=[repeated])), frozen)

    def test_one_shared_request_and_no_request_for_mismatched_target_build(self):
        builds = dict.fromkeys(self.batch['headerIds'], BUILD)
        builds['3'] = '6854'
        rows = {mid: dict(complete=False) for mid in ['1', '2', '3']}
        self.assertEqual(needed_clocks(self.batch, rows, builds), {'5'})
        builds['5'] = '6854'
        self.assertEqual(needed_clocks(self.batch, rows, builds), set())
