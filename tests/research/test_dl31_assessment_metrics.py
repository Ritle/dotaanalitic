import unittest

from test_conditional_future_evaluate import fixture
from conditional_future_evaluate import evaluate
from dl31_assessment_metrics import reduce_bundle


class DreamLeague31MetricTests(unittest.TestCase):
    def test_complete_reduction_matches_frozen_synthetic_reference(self):
        for case in ('positive', 'negative', 'empty', 'incomplete', 'missing_calibrator'):
            with self.subTest(case=case):
                data = fixture(0 if case == 'empty' else 50)
                if case == 'negative':
                    data['artifact']['models']['H2']['coefficients'] = [1, -1]
                if case == 'incomplete':
                    data['bundle']['cohort']['denominatorComplete'] = False
                if case == 'missing_calibrator':
                    data['artifact']['models']['H2']['calibration'] = {'status': 'insufficient'}
                reference = evaluate(data)
                numbers = reduce_bundle(data['bundle'], data['artifact'])
                for key in ('format', 'syntheticOnly', 'basis', 'sourceLedger', 'independentTestCompleted',
                            'trainingPerformed', 'calibrationFittingPerformed', 'releaseGatePassed',
                            'activationAllowed', 'deployable'):
                    reference.pop(key)
                if reference['status'] == 'positive_synthetic_only':
                    reference['status'] = 'criteria_met'
                self.assertEqual(numbers, reference)
