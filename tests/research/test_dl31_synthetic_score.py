import unittest
from test_conditional_future_evaluate import fixture
import conditional_future_evaluate as evaluator
from dl31_synthetic_score import rehearse


class DreamLeague31RehearsalTests(unittest.TestCase):
    def setUp(self):
        case = fixture(0)
        self.bundle, self.artifact = case['bundle'], case['artifact']
        cohort = self.bundle['cohort']
        cohort['window'] = {'fromAt': '2027-01-19T00:00:00.000Z', 'until': '2027-02-02T00:00:00.000Z'}
        cohort['scope'][0]['editionKey'] = 'DreamLeague Season 31'

    def test_exact_edition_window_without_changing_parent_policy(self):
        original = evaluator.POLICY
        replay = rehearse(self.bundle, self.artifact)
        self.assertEqual(replay['report']['status'], 'insufficient')
        self.assertFalse(replay['report']['scoringPerformed'])
        self.assertEqual(replay['simulatedSchedule']['assessedAt'], '2027-02-09T00:00:00.000Z')
        self.assertIs(evaluator.POLICY, original)
        self.assertEqual(original['evaluation']['durationDays'], 28)
        self.bundle['cohort']['counts']['pairedMaps'] = 1
        with self.assertRaises(ValueError):
            rehearse(self.bundle, self.artifact)
        self.assertIs(evaluator.POLICY, original)

    def test_refuses_real_inputs_and_shifted_window(self):
        for section in self.bundle.values():
            section['syntheticOnly'] = False
            with self.assertRaisesRegex(ValueError, 'synthetic_bundle_required'):
                rehearse(self.bundle, self.artifact)
            section['syntheticOnly'] = True
        self.bundle['cohort']['window']['until'] = '2027-02-03T00:00:00.000Z'
        with self.assertRaisesRegex(ValueError, 'dl31_scope_required'):
            rehearse(self.bundle, self.artifact)

    def test_journal_clocks_reach_the_evaluator(self):
        clocks={'registeredAt':'2027-01-17T10:00:00.000Z','assessedAt':'2027-02-08T23:59:59.999Z'}
        replay=rehearse(self.bundle,self.artifact,clocks)
        self.assertEqual(replay['report']['status'],'not_due')
        self.assertEqual(replay['simulatedSchedule']['registeredAt'],clocks['registeredAt'])
        self.assertEqual(replay['simulatedSchedule']['assessedAt'],clocks['assessedAt'])
