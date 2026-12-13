import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_dreamleague_6788_next import BATCHES, BUILD, SERIES, select_batch
from review_h3_ewc_clocks import processed_before


class DreamLeague6788FollowUpTest(unittest.TestCase):
    def test_selects_frozen_validation_batch_and_rejects_repeated_requests(self):
        keys = [json.dumps(['opendota', sid]) for sid in SERIES]
        queue = dict(series={key: dict(window='validation') for key in keys})
        batch = dict(buildHypothesis=BUILD, batch=[dict(series=key) for key in keys],
                     headerIds=list('1234567'), clockIds=list('123'))
        previous = dict(nextBatches=[dict(buildHypothesis='6790'), batch])
        self.assertEqual(select_batch(previous, queue), batch)

        with self.assertRaisesRegex(ValueError, 'differs from plan'):
            select_batch(dict(nextBatches=[dict(batch, clockIds=['1', '1', '2'])]), queue)
        queue['series'][keys[0]]['window'] = 'calibration'
        with self.assertRaisesRegex(ValueError, 'differs from plan'):
            select_batch(previous, queue)

    def test_a_shared_source_can_be_late_for_one_target_and_timely_for_another(self):
        clock = dict(parsedDateTime=100, statsDateTime=102)
        self.assertFalse(processed_before(clock, 101 * 10**6))
        self.assertFalse(processed_before(clock, 102 * 10**6))
        self.assertTrue(processed_before(clock, 103 * 10**6))

    def test_follow_up_has_its_own_scope_and_baseline(self):
        spec = BATCHES['follow-up']
        self.assertEqual(len(spec.prior_reports), 2)
        self.assertNotEqual(spec.output, BATCHES['next'].output)
        keys = [json.dumps(['opendota', sid]) for sid in spec.series]
        queue = dict(series={key: dict(window='validation') for key in keys})
        batch = dict(buildHypothesis=BUILD, batch=[dict(series=key) for key in keys],
                     headerIds=list('12345'), clockIds=list('123'))
        previous = dict(nextBatches=[batch])
        self.assertEqual(select_batch(previous, queue, spec), batch)
        with self.assertRaisesRegex(ValueError, 'differs from plan'):
            select_batch(previous, queue)

    def test_alternate_batch_can_request_four_clocks_for_two_new_headers(self):
        spec = BATCHES['alternate']
        self.assertEqual(len(spec.prior_reports), 3)
        keys = [json.dumps(['opendota', sid]) for sid in spec.series]
        queue = dict(series={key: dict(window='validation') for key in keys})
        batch = dict(buildHypothesis=BUILD, batch=[dict(series=key) for key in keys],
                     headerIds=list('12'), clockIds=list('1234'))
        self.assertEqual(select_batch(dict(nextBatches=[batch]), queue, spec), batch)
        with self.assertRaisesRegex(ValueError, 'differs from plan'):
            select_batch(dict(nextBatches=[dict(batch, clockIds=list('123'))]), queue, spec)
