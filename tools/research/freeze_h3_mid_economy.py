"""Freeze a label-free paired comparison of H2 with historical mid economy."""
import argparse
import json
from math import isfinite
from pathlib import Path

from audit_h3_mid_economy import DATASET, DATASET_SHA, REPORT as ECONOMY
from audit_h3_training_profiles import index
from audit_wallachia_client_stats import read_pinned, require
from freeze_h3_role_practice import PLAN as COHORT

PLAN = Path('docs/evidence/s3-04-h3-mid-economy-plan.json')
PINS = {COHORT.as_posix(): 'fbc1899ce930abf5a7f063d9ff6d60e527b24ffb3e476a44e1e48fd9d9cb837d',
        ECONOMY.as_posix(): 'af0c98d7b435cb72eefe8c484c7d1c0217adf87ec1ceb35ba9581bca47b169a3',
        DATASET: DATASET_SHA}
MODELS = ['H2', 'H2_with_mid_economy']
EXTRA = ['midGoldDelta600ShrunkPer1000', 'midXpDelta600ShrunkPer1000']
SHRINKAGE_MAPS = 3
UNIT = 1000


def economy_input(mean, n):
    require(type(n) is int and n >= 0, 'Invalid observation count')
    if n == 0:
        require(mean is None, 'Empty sample has an observed mean')
        return 0.0
    require(type(mean) in (int, float) and isfinite(mean), 'Observed sample requires a finite mean')
    return round((mean / UNIT) * n / (n + SHRINKAGE_MAPS), 12)


def freeze_row(base, h2, evidence, order):
    require(base['matchId'] == h2['matchId'] == evidence['matchId'] and
            base['window'] == evidence['window'] == h2['nominalWindow'] and
            base['teamASide'] == h2['teamASide'] == evidence['teamASide'] and
            base['seriesKey'] == h2['seriesKey'] and base['startedAt'] == h2['startedAt'], 'Target differs')
    inputs = [h2['inputs'][k] for k in order]
    require(inputs == base['inputs'][:2] and all(isfinite(v) for v in inputs), 'H2 features differ')
    history = evidence['retrospective']
    gold, xp = history['goldN'], history['xpN']
    require(0 <= history['bothN'] <= min(gold, xp) and gold + xp - history['bothN'] <= history['priorMaps'],
            'Invalid overlap of gold and XP history')
    inputs.extend([economy_input(history['meanGoldDeltaAB'], gold), economy_input(history['meanXpDeltaAB'], xp)])
    row = {k: base[k] for k in ('matchId', 'window', 'seriesKey', 'startedAt', 'teamASide', 'inWholeSeriesComparison')}
    return row | {'inputs': inputs, 'goldN': gold, 'xpN': xp}


def build():
    cohort = read_pinned(COHORT, PINS[COHORT.as_posix()])
    source = read_pinned(ECONOMY, PINS[ECONOMY.as_posix()])
    dataset = read_pinned(DATASET, DATASET_SHA)
    order = dataset['featureOrder']
    require(order == cohort['featureOrder'][:2] and len(order) == 2 and
            source['datasetSha256'] == cohort['inputs'][DATASET] == DATASET_SHA and source['second'] == 600,
            'Incompatible H2 sources')
    baseline = index([r for r in dataset['rows'] if r['pairedEligible']])
    economy = index(source['maps'])
    require(index(cohort['maps']).keys() == baseline.keys() == economy.keys(), 'Different H2 cohort')
    rows = [freeze_row(r, baseline[r['matchId']], economy[r['matchId']], order) for r in cohort['maps']]
    partitions = {}
    for window, previous in cohort['partitions'].items():
        members = [r for r in rows if r['window'] == window]
        paired = [r for r in members if r['inWholeSeriesComparison']]
        require(len(members) == previous['h2Eligible'] and len(paired) == previous['wholeSeriesComparisonMaps']
                and len({r['seriesKey'] for r in paired}) == previous['wholeObservedSeries'], 'Different partition')
        partitions[window] = {k: previous[k] for k in ('plannedTargets', 'h2Eligible', 'wholeSeriesComparisonMaps',
                                                       'wholeObservedSeries')}
        partitions[window].update(pairedWithBoth=sum(r['goldN'] > 0 and r['xpN'] > 0 for r in paired),
                                  pairedWithoutEither=sum(r['goldN'] == r['xpN'] == 0 for r in paired))
    return {'format': 'h3-mid-economy-comparison-plan-v1', 'scope': cohort['scope'],
            'trainingPerformed': False, 'scoringPerformed': False, 'independentTest': False, 'deployable': False,
            'inputs': PINS, 'verifiedLabelsSha256ForLaterFit': cohort['verifiedLabelsSha256ForLaterFit'],
            'featureOrder': order + EXTRA, 'baselineFeatureCount': 2,
            'featureRule': {'historyMode': 'retrospective', 'orientation': 'target team A hero minus B hero',
                            'sample': 'frozen 90-day other-series pro mid pairs, pooled patches, one vote per map',
                            'mean': 'signed mean at second 600 from frozen coverage report, separate n per measure',
                            'formula': 'round((mean / unit) * n / (n + shrinkageMaps), 12) for n > 0',
                            'unit': UNIT, 'shrinkageMaps': SHRINKAGE_MAPS,
                            'emptySample': 'zero model contribution, raw mean remains null in source',
                            'counts': 'diagnostic only; no sample-size filter or coefficient'},
            'fit': cohort['fit'] | {'models': MODELS}, 'calibration': cohort['calibration'] | {'models': MODELS},
            'parityTolerance': cohort['parityTolerance'], 'evaluation': cohort['evaluation'],
            'sampleFloors': cohort['sampleFloors'], 'partitions': partitions, 'maps': rows}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    mode = parser.parse_args().mode
    plan = build()
    if mode == 'write':
        with PLAN.open('x', encoding='utf8', newline='\n') as out:
            head = {k: v for k, v in plan.items() if k != 'maps'}
            out.write(json.dumps(head, indent=2)[:-2] + ',\n  "maps": [\n')
            out.write(',\n'.join('    ' + json.dumps(r, allow_nan=False) for r in plan['maps']) + '\n  ]\n}\n')
    else:
        require(plan == json.loads(PLAN.read_bytes()), 'Mid economy plan differs')
    print(json.dumps(plan['partitions']))
