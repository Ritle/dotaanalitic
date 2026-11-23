"""Freeze the role-practice comparison on the original H2 development maps, before fitting."""
import argparse
import json
from collections import Counter, defaultdict
from math import fsum, isfinite, log1p
from pathlib import Path

from audit_h3_role_practice import INPUTS, WINDOWS, identity, micros, practice_inputs, slot_counts
from audit_h3_training_profiles import DATASET, index
from audit_wallachia_client_stats import read_pinned, require
from freeze_h3_profile_comparison import POLICY, RECEIPT

PLAN = Path('docs/evidence/s3-04-h3-role-practice-plan.json')
ORDER = ['eloLogit', 'observedHeroPracticeLog90Delta', 'observedExpectedRolePracticeLog90Delta']
MODELS = ['H2', 'H2_with_role_practice']
STATES = ('unknownExpected', 'duplicateExpected', 'zeroObservedPractice', 'noHistoricalPosition',
          'noMatchingPosition', 'observedMatchingPosition')


def side_input(roles, counts):
    require(len(roles) == len(counts) == 5, 'Expected five players')
    frequency = Counter(roles)
    states = Counter()
    values = []
    for role, c in zip(roles, counts, strict=True):
        value = 0
        if role is None:
            state = 'unknownExpected'
        elif frequency[role] > 1:
            state = 'duplicateExpected'
        elif not c['allRoles']:
            state = 'zeroObservedPractice'
        elif not (c['samePosition'] + c['otherPosition']):
            state = 'noHistoricalPosition'
        elif not c['samePosition']:
            state = 'noMatchingPosition'
        else:
            state = 'observedMatchingPosition'
            value = log1p(c['samePosition'])
        states[state] += 1
        values.append(value)
    return fsum(values) / 5, states


def compare_sides(roles, counts, team_a):
    require(team_a in ('radiant', 'dire'), 'Unbound A/B orientation')
    radiant, r_states = side_input(roles[:5], counts[:5])
    dire, d_states = side_input(roles[5:], counts[5:])
    return round((radiant - dire) if team_a == 'radiant' else (dire - radiant), 12), r_states + d_states


def comparison_members(rows, groups):
    windows = defaultdict(set)
    by_series = defaultdict(set)
    for row in rows:
        series = tuple(json.loads(row['seriesKey']))
        windows[series].add(row['window'])
        by_series[series].add(row['matchId'])
    require(all(len(w) == 1 for w in windows.values()), 'Series crosses a window')
    included = set()
    for series, ids in by_series.items():
        require(series in groups and ids <= groups[series], 'Unknown series member')
        if ids == groups[series]:
            included.update(ids)
    return included


def build():
    maps, targets, groups, ledger, features, history, positions = practice_inputs()
    pins = INPUTS | {POLICY: '32785db3ae5c7e227940c44fa2be5bfd1a9be747ab9cf4479e4a39932be810c9',
                     RECEIPT: '1075421650e452d0c4104593769610391a8b4e6f8f2bed623db69696708fb2a0'}
    policy = read_pinned(POLICY, pins[POLICY])
    receipt = read_pinned(RECEIPT, pins[RECEIPT])
    pins[DATASET] = receipt['artifacts']['dataset.json']
    dataset = read_pinned(DATASET, pins[DATASET])
    source = index([r for r in dataset['rows'] if r['pairedEligible'] and r['nominalWindow'] in WINDOWS])
    require(source.keys() == maps.keys() and dataset['featureOrder'] == ORDER[:2], 'H2 cohort/schema changed')
    partitions = {}
    rows = []
    slot_states = defaultdict(Counter)
    windows = {w['name']: w for w in policy['windows']}
    for mid, m in maps.items():
        h2 = source[mid]
        f = features[mid]['feature']
        window = h2['nominalWindow']
        cutoff = micros(m['startedAt'])
        require(h2['seriesKey'] == targets[mid]['seriesKey'] == features[mid]['seriesKey'] and
                window == targets[mid]['window'] == features[mid]['nominalWindow'] and
                h2['startedAt'] == m['startedAt'] and int(f['scenario']['cutoffAtUs']) == cutoff and
                micros(windows[window]['from']) <= cutoff < micros(windows[window]['until']), 'Target binding differs')
        players = {identity(p): p for p in f['teamA'] + f['teamB']}
        ids = [identity(p) for p in m['members']]
        side = h2['teamASide']
        require(set(players) == set(ids) and {identity(p) for p in f['teamA']} ==
                set(ids[:5] if side == 'radiant' else ids[5:]), 'H2 side or roster differs')
        roles = [p['role'] for p in ledger['predictions'][mid]['retrospective']]
        counts = [slot_counts(players[k], mid, cutoff, r, history, positions, False)
                  for k, r in zip(ids, roles, strict=True)]
        delta, states = compare_sides(roles, counts, side)
        slot_states[window].update(states)
        inputs = [h2['inputs'][k] for k in ORDER[:2]] + [delta]
        require(all(isfinite(x) for x in inputs) and inputs[1] == f['feature'], 'H2 input mismatch')
        rows.append({'matchId': mid, 'startedAt': m['startedAt'], 'window': window, 'seriesKey': h2['seriesKey'],
                     'teamASide': side, 'inputs': inputs, 'slotStates': dict(sorted(states.items()))})
    primary = comparison_members(rows, groups)
    for r in rows:
        r['inWholeSeriesComparison'] = r['matchId'] in primary
    for window in WINDOWS:
        cohort = [r for r in rows if r['window'] == window]
        common = [r for r in cohort if r['inWholeSeriesComparison']]
        planned = sum(r['nominalWindow'] == window for r in dataset['rows'])
        require(planned == receipt['partitions'][window]['plannedDenominator'] and
                len(cohort) == receipt['partitions'][window]['pairedMaps'], 'Original denominator changed')
        partitions[window] = {'plannedTargets': planned, 'h2Eligible': len(cohort), 'withRoleInput': len(cohort),
                              'wholeSeriesComparisonMaps': len(common),
                              'wholeObservedSeries': len({r['seriesKey'] for r in common}),
                              'nonzeroAdditionalInput': sum(r['inputs'][2] != 0 for r in cohort),
                              'slotStates': {k: slot_states[window][k] for k in STATES}}
    rows.sort(key=lambda r: (WINDOWS.index(r['window']), r['startedAt'], int(r['matchId'])))
    return {'format': 'h3-role-practice-comparison-plan-v1', 'scope': 'retrospective_exposed_development_only',
            'trainingPerformed': False, 'scoringPerformed': False, 'deployable': False, 'inputs': pins,
            'verifiedLabelsSha256ForLaterFit': receipt['artifacts']['labels.json'], 'featureOrder': ORDER,
            'featureRule': {'perPlayer': 'log1p(matching observed player/account/hero maps in prior H2 90d window)',
                            'expectedRole': 'frozen retrospective prior-other-series suggestion',
                            'unknownOrDuplicateExpectedOnOwnSide': 'omit contribution for affected slots only',
                            'unknownPastPositions': 'omit unlabelled observations; retain observed lower bound',
                            'noObservedMatch': 'zero additional contribution; retain diagnostic state',
                            'contrast': 'sum contributions A/5 minus B/5; round delta to 12 decimal places',
                            'slotStates': 'diagnostics only; no learned coefficients or selection'},
            'fit': policy['fitting'] | {'models': MODELS}, 'baselineFeatureCount': 2,
            'calibration': policy['calibration'] | {'models': MODELS, 'cohort': 'same_whole_series_for_both'},
            'sampleFloors': policy['sampleFloors'], 'parityTolerance': policy['environment']['parityTolerance'],
            'evaluation': {'primaryCohort': 'all whole observed series within the frozen late development window',
                           'denominator': 'all original planned late targets, including H2-ineligible',
                           'primaryMetric': 'mean calibrated log loss augmented minus H2; probabilities clipped at 1e-15',
                           'bootstrap': policy['evaluation']['bootstrap'], 'seriesOrder': 'lexical seriesKey',
                           'secondary': ['raw/calibrated log loss, Brier, accuracy and 10-bin ECE',
                                         'paired calibrated Brier delta and map/series coverage'],
                           'ece': 'equal width bins of team A probability, final bin includes one',
                           'positive': 'floors, provenance, calibration and parity pass; paired coverage >= 0.80; '
                                       'upper 95% bootstrap bound < 0; Brier delta <= 0; augmented ECE <= 0.10',
                           'invalid': 'insufficient; no raw fallback',
                           'otherValidResult': 'no_positive_development_signal',
                           'firstResult': 'preserve including negative or insufficient; no tuning on late window'},
            'partitions': partitions, 'maps': rows}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    args = parser.parse_args()
    plan = build()
    if args.mode == 'write':
        with PLAN.open('x', encoding='utf8', newline='\n') as out:
            head = {k: v for k, v in plan.items() if k != 'maps'}
            out.write(json.dumps(head, indent=2)[:-2] + ',\n  "maps": [\n')
            out.write(',\n'.join('    ' + json.dumps(r, allow_nan=False) for r in plan['maps']) + '\n  ]\n}\n')
    else:
        require(plan == json.loads(PLAN.read_bytes()), 'Frozen role-practice plan differs')
    print(json.dumps(plan['partitions']))
