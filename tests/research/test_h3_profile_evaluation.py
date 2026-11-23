import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools/research'))
from evaluate_h3_profiles import pair_interval, snapshot


class ProfileEvaluationTest(unittest.TestCase):
    def test_bootstrap_resamples_whole_series_and_weights_maps(self):
        def row(series, probability):
            return {'seriesKey': series, 'label': True, 'predictions': {
                name: {'probability': p, 'logit': math.log(p / (1 - p))}
                for name, p in [('baselineCal', .5), ('augmentedCal', probability)]}}
        rows = [row('two', .75), row('one', .25), row('two', .75)]
        policy = {'replicates': 2000, 'seed': 42}
        interval = pair_interval(rows, policy)['logLoss']
        gain, loss = -math.log(1.5), -math.log(.5)
        self.assertAlmostEqual(interval['delta'], (2 * gain + loss) / 3)
        self.assertAlmostEqual(interval['lower'], gain)
        self.assertAlmostEqual(interval['upper'], loss)
        self.assertEqual(interval, pair_interval(rows[::-1], policy)['logLoss'])

    def test_saved_first_result_cannot_change(self):
        with tempfile.TemporaryDirectory() as directory:
            p = Path(directory) / 'result.json'
            p.write_text(json.dumps({'status': 'first'}))
            snapshot(p, {'status': 'first'}, verify=True)
            with self.assertRaises(ValueError):
                snapshot(p, {'status': 'new'}, verify=False)
            self.assertEqual(json.loads(p.read_bytes()), {'status': 'first'})


if __name__ == '__main__':
    unittest.main()
