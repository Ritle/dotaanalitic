"""Freeze the paired H2 comparison before fitting either model or reading outcomes."""
import argparse
import json
from math import isfinite
from pathlib import Path

from audit_h3_core_economy import REPORT as ECONOMY
from audit_h3_mid_economy import DATASET, DATASET_SHA
from audit_h3_side_lanes import LANES
from audit_h3_training_profiles import index
from audit_wallachia_client_stats import read_pinned, require
from freeze_h3_mid_economy import COHORT, PINS as MID_PINS, SHRINKAGE_MAPS, UNIT

PLAN = Path('docs/evidence/s3-04-h3-core-economy-plan.json')
PINS = {COHORT.as_posix(): MID_PINS[COHORT.as_posix()], DATASET: DATASET_SHA,
        ECONOMY.as_posix(): '6d50993a35d8fe60d729ebe9dc0b3df13cc9ec04cb81b74e7ee02e772eb218bc'}
MODELS = ['H2', 'H2_with_core_economy']
MEASURES = [('goldN', 'meanGoldCarryMinusOff'), ('xpN', 'meanXpCarryMinusOff')]
FEATURES = ['sideLaneGoldContrast600ShrunkPer1000', 'sideLaneXpContrast600ShrunkPer1000']


def contrast(lane_a, lane_b, count, mean):
    for lane in (lane_a, lane_b):
        n, value = lane[count], lane[mean]
        require(type(n) is int and 0 <= n <= lane['priorN'], 'Invalid lane count')
        require((n == 0 and value is None) or
                (n > 0 and type(value) in (float, int) and isfinite(value)), 'Invalid lane mean')
    n = min(lane_a[count], lane_b[count])
    if n == 0:
        return 0.0
    return round(((lane_a[mean] - lane_b[mean]) / UNIT) * n / (n + SHRINKAGE_MAPS), 12)


def freeze_row(base, h2, evidence, order):
    require(base['matchId'] == h2['matchId'] == evidence['matchId'] and
            base['window'] == evidence['window'] == h2['nominalWindow'] and
            base['startedAt'] == h2['startedAt'] and base['seriesKey'] == h2['seriesKey'] and
            base['teamASide'] == h2['teamASide'] and h2['teamASide'] in ('radiant', 'dire'), 'Target differs')
    inputs = [h2['inputs'][k] for k in order]
    require(inputs == base['inputs'][:2] and all(isfinite(v) for v in inputs), 'H2 inputs differ')
    by_side = evidence['retrospective']
    a, b = (by_side[k] for k in (LANES if h2['teamASide'] == 'radiant' else reversed(LANES)))
    row = {k: base[k] for k in ('matchId', 'window', 'seriesKey', 'startedAt', 'teamASide', 'inWholeSeriesComparison')}
    for count, mean in MEASURES:
        inputs.append(contrast(a, b, count, mean))
        row[count] = [a[count], b[count]]
    return row | {'inputs': inputs}


def build():
    cohort = read_pinned(COHORT, PINS[COHORT.as_posix()])
    source = read_pinned(ECONOMY, PINS[ECONOMY.as_posix()])
    dataset = read_pinned(DATASET, DATASET_SHA)
    order = dataset['featureOrder']
    require(order == cohort['featureOrder'][:2] and len(order) == 2 and cohort['inputs'][DATASET] == DATASET_SHA
            and source['second'] == 600 and source['orientation'] == 'carry minus opposing offlaner',
            'Incompatible feature sources')
    h2 = index([r for r in dataset['rows'] if r['pairedEligible']])
    history = index(source['maps'])
    require(index(cohort['maps']).keys() == h2.keys() == history.keys(), 'Different H2 cohort')
    rows = [freeze_row(r, h2[r['matchId']], history[r['matchId']], order) for r in cohort['maps']]
    partitions = {}
    for window, parent in cohort['partitions'].items():
        members = [r for r in rows if r['window'] == window]
        paired = [r for r in members if r['inWholeSeriesComparison']]
        require(len(members) == parent['h2Eligible'] and len(paired) == parent['wholeSeriesComparisonMaps']
                and len({r['seriesKey'] for r in paired}) == parent['wholeObservedSeries'], 'Different partition')
        block = {k: parent[k] for k in ('plannedTargets', 'h2Eligible', 'wholeSeriesComparisonMaps', 'wholeObservedSeries')}
        for count, _ in MEASURES:
            coverage = [sum(n > 0 for n in r[count]) for r in paired]
            block[count] = dict(zip(('neitherLane', 'oneLane', 'bothLanes'), (coverage.count(i) for i in range(3))))
        partitions[window] = block
    return {'format': 'h3-core-economy-comparison-plan-v1', 'scope': cohort['scope'],
            'trainingPerformed': False, 'scoringPerformed': False, 'independentTest': False, 'deployable': False,
            'inputs': PINS, 'verifiedLabelsSha256ForLaterFit': cohort['verifiedLabelsSha256ForLaterFit'],
            'featureOrder': order + FEATURES, 'baselineFeatureCount': 2,
            'featureRule': {'historyMode': 'retrospective', 'second': 600,
                            'sample': 'prior 90-day other-series pro encounters of the same directed carry/off heroes',
                            'orientation': 'A carry minus opposing offlaner gap less B carry minus opposing offlaner gap',
                            'formula': 'round(((meanA - meanB) / unit) * n / (n + shrinkageMaps), 12)',
                            'n': 'minimum of the two lane counts for this measure',
                            'unit': UNIT, 'shrinkageMaps': SHRINKAGE_MAPS,
                            'missingLane': 'zero contribution for this measure; keep map and both original counts',
                            'counts': 'in team A, team B order; diagnostics only'},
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
            header = {k: v for k, v in plan.items() if k != 'maps'}
            out.write(json.dumps(header, indent=2)[:-2] + ',\n  "maps": [\n')
            out.write(',\n'.join('    ' + json.dumps(r, allow_nan=False) for r in plan['maps']) + '\n  ]\n}\n')
    else:
        require(plan == json.loads(PLAN.read_bytes()), 'Core economy plan differs')
    print(json.dumps(plan['partitions']))
