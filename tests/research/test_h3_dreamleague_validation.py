import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_dreamleague_validation import FIRST, PLAN, read_pinned, validation_plan


class DreamLeagueValidationTests(unittest.TestCase):
    def setUp(self):
        self.plan = read_pinned(*PLAN)
        self.first = read_pinned(*FIRST)

    def test_capture_uses_only_six_outstanding_maps(self):
        event, pilots, reused, requests = validation_plan(self.plan, self.first)
        self.assertEqual(event['providerLeagueId'], '19696')
        self.assertEqual(len(pilots), 3)
        self.assertEqual(reused, {'8809490207', '8810894092', '8810990695'})
        self.assertEqual(
            requests, ['8810452708', '8811618989', '8811706161', '8813536582', '8813653439', '8813775647']
        )

    def test_rejects_substitution_even_with_the_same_number_of_reused_headers(self):
        self.first['headers']['8810452708'] = self.first['headers'].pop('8809490207')
        with self.assertRaisesRegex(ValueError, 'Unexpected set'):
            validation_plan(self.plan, self.first)

    def test_rejects_missing_validation_series(self):
        period = next(p for p in self.plan['periods'] if p['window'] == 'validation')
        event = next(e for e in period['events'] if e['providerLeagueId'] == '19696')
        event['commonWitnessSeries'].pop()
        with self.assertRaisesRegex(ValueError, 'Incomplete validation series'):
            validation_plan(self.plan, self.first)
