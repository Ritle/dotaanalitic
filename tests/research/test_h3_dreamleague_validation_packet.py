from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_dreamleague_validation_packet import validate_scope


class DreamLeaguePacketScopeTest(unittest.TestCase):
    def test_packet_preserves_each_frozen_prefix_and_processes_remaining_series(self):
        previous = dict(nextBatches=[
            dict(buildHypothesis='6788', batch=[{'series': 'first'}]),
            dict(buildHypothesis='6790', batch=[{'series': 'second'}]),
        ])
        batches = [
            dict(buildHypothesis='6788', batch=[{'series': 'first'}], remainingSeries=[]),
            dict(buildHypothesis='6790', batch=[{'series': 'second'}, {'series': 'third'}], remainingSeries=[]),
        ]
        validate_scope(dict(batches=batches), previous)
        with self.assertRaisesRegex(ValueError, 'differs from the frozen queue'):
            validate_scope(dict(batches=[batches[0], dict(batches[1], batch=[{'series': 'third'}])]), previous)
        with self.assertRaisesRegex(ValueError, 'differs from the frozen queue'):
            validate_scope(dict(batches=[batches[0], dict(batches[1], remainingSeries=['fourth'])]), previous)
        with self.assertRaisesRegex(ValueError, 'scope changed'):
            validate_scope(dict(batches=batches[:1]), previous)

    def test_follow_up_must_equal_the_entire_pinned_plan(self):
        batches = [dict(buildHypothesis='6790', remainingSeries=[], headerIds=['1'], clockIds=[])]
        event = dict(batches=batches, observedSeries=74)
        validate_scope(event, dict(nextPlan=event))

        with self.assertRaisesRegex(ValueError, 'differs from the frozen follow-up queue'):
            validate_scope(dict(event, observedSeries=73), dict(nextPlan=event))
        unsupported = dict(event, batches=[dict(batches[0], buildHypothesis='6791')])
        with self.assertRaisesRegex(ValueError, 'differs from the frozen follow-up queue'):
            validate_scope(unsupported, dict(nextPlan=unsupported))
