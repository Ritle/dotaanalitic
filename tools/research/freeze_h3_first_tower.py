"""Freeze one retrospective first-tower feature and a paired evaluation against H2."""
import argparse
import json
from collections import defaultdict
from math import fsum, isfinite
from pathlib import Path

from audit_h3_first_tower import (ARCHIVE, ARCHIVE_SHA, COHORT, COHORT_SHA, HISTORY, PINS_MID,
                                 REPORT as COVERAGE, SIDES, WINDOW_US, classify, history_input, micros)
from audit_h3_training_profiles import index
from audit_wallachia_client_stats import read_pinned, require
from freeze_h3_mid_economy import SHRINKAGE_MAPS
from freeze_h3_role_practice import POLICY

PLAN = Path('docs/evidence/s3-04-h3-first-tower-plan.json')
PLAN_SHA = '31af55eb7aaa3c9a8e7af0980ed9f8b86bb408ecbc61b9254d8e8ac68ab48fbe'
COVERAGE_SHA = 'e677cd4a70335dd807ff737c41849c8ed55233d6bf256b2923a855a9eedcf5a7'
PINS = {ARCHIVE.as_posix(): ARCHIVE_SHA, HISTORY: PINS_MID[HISTORY], COHORT.as_posix(): COHORT_SHA,
        COVERAGE.as_posix(): COVERAGE_SHA, POLICY: '32785db3ae5c7e227940c44fa2be5bfd1a9be747ab9cf4479e4a39932be810c9'}
TIME_SCALE_SECONDS = 600
FEATURE = 'firstOuterTowerTempo90Delta'
MODELS = ['H2', 'H2_with_first_tower_tempo']


def signed_tempo(second, own_side_lost):
    require(type(second) is int and second >= 0 and type(own_side_lost) is bool, 'Invalid first tower event')
    magnitude = TIME_SCALE_SECONDS / (TIME_SCALE_SECONDS + second)
    return -magnitude if own_side_lost else magnitude


def hero_input(history, cutoff, series):
    values = [value for start, end, previous, value in history
              if previous and previous != series and cutoff - WINDOW_US <= start < end < cutoff]
    n = len(values)
    return n, sum(v < 0 for v in values), fsum(values) / (n + SHRINKAGE_MAPS)


def combine(slots):
    require(len(slots) == 10, 'Expected two fives')
    a, b = slots[:5], slots[5:]
    if not any(n for n, _, _ in a) or not any(n for n, _, _ in b):
        return 0.0
    return round((fsum(v for _, _, v in a) - fsum(v for _, _, v in b)) / 5, 12)


def build():
    parent = read_pinned(COHORT, COHORT_SHA)
    previous = read_pinned(COVERAGE, COVERAGE_SHA)
    policy = read_pinned(POLICY, PINS[POLICY])
    history = history_input()
    archive = read_pinned(ARCHIVE, ARCHIVE_SHA)
    require(archive['historySha256'] == PINS[HISTORY] and archive['maps'].keys() == history.keys()
            and all(previous['inputs'][k] == PINS[k] for k in (ARCHIVE.as_posix(), HISTORY, COHORT.as_posix())),
            'Incompatible historical inputs')
    by_hero = defaultdict(list)
    for mid, entry in archive['maps'].items():
        h = history[mid]
        require(h['receiptSha256'] == entry['sha'], 'Mismatched tower receipt')
        state, second, lost_side = classify(entry['source'])
        if state != 'known' or not h['seriesId']:
            continue
        start, end = int(h['startedAtUs']), int(h['completedAtUs'])
        for p in h['players']:
            value = signed_tempo(second, SIDES[int(p['slot'] >= 128)] == lost_side)
            by_hero[p['heroId']].append((start, end, h['seriesId'], value))

    evidence = index(previous['maps'])
    require(index(parent['maps']).keys() == evidence.keys() and parent['baselineFeatureCount'] == 2
            and parent['featureOrder'][:2] == ['eloLogit', 'observedHeroPracticeLog90Delta'], 'Different H2 cohort')
    windows = {w['name']: w for w in policy['windows'] if w['name'] in parent['partitions']}
    output = []
    for base in parent['maps']:
        mid = base['matchId']
        target, audit = history[mid], evidence[mid]
        cutoff = micros(base['startedAt'])
        window = windows[base['window']]
        require(cutoff == int(target['startedAtUs']) and micros(window['from']) <= cutoff < micros(window['until'])
                and audit['window'] == base['window'] and target['seriesId']
                and json.loads(base['seriesKey']) == ['opendota', target['seriesId']], 'Target differs')
        heroes = [p['heroId'] for p in sorted(target['players'], key=lambda p: p['slot'])]
        require(base['teamASide'] in SIDES and len(set(heroes)) == len(heroes) == 10, 'Invalid draft')
        if base['teamASide'] == 'dire':
            heroes = heroes[5:] + heroes[:5]
        slots = [hero_input(by_hero[h], cutoff, target['seriesId']) for h in heroes]
        require([[h, n, own] for h, (n, own, _) in zip(heroes, slots)] == [s[:3] for s in audit['slotsAB']],
                'Hero, side or number of observations differs from coverage audit')
        inputs = base['inputs'][:2] + [combine(slots)]
        require(all(isfinite(v) for v in inputs), 'Invalid feature vector')
        row = {k: base[k] for k in ('matchId', 'window', 'seriesKey', 'startedAt', 'teamASide', 'inWholeSeriesComparison')}
        output.append(row | {'inputs': inputs, 'historyCountsAB': [s[0] for s in slots]})

    partitions = {}
    for name, p in parent['partitions'].items():
        rows = [r for r in output if r['window'] == name and r['inWholeSeriesComparison']]
        require(len(rows) == p['wholeSeriesComparisonMaps'] and len({r['seriesKey'] for r in rows}) ==
                p['wholeObservedSeries'], 'Different whole-series membership')
        partitions[name] = {k: p[k] for k in ('plannedTargets', 'h2Eligible', 'wholeSeriesComparisonMaps',
                                               'wholeObservedSeries')} | {
            'allTenObserved': sum(min(r['historyCountsAB']) > 0 for r in rows),
            'allTenAtLeastThree': sum(min(r['historyCountsAB']) >= 3 for r in rows),
            'nonzeroExtraInput': sum(r['inputs'][2] != 0 for r in rows)}
    return {'format': 'h3-first-tower-comparison-plan-v1', 'scope': parent['scope'], 'independentTest': False,
            'trainingPerformed': False, 'scoringPerformed': False, 'deployable': False, 'inputs': PINS,
            'verifiedLabelsSha256ForLaterFit': parent['verifiedLabelsSha256ForLaterFit'],
            'featureOrder': parent['featureOrder'][:2] + [FEATURE], 'baselineFeatureCount': 2,
            'featureRule': {'history': 'retrospective; 90 days; verified completed pro maps of other known series; pooled patches',
                            'event': 'unique losing side of first T1 destruction consistent with final tower masks',
                            'timeScaleSeconds': TIME_SCALE_SECONDS, 'shrinkageMaps': SHRINKAGE_MAPS,
                            'hero': 'sum(sign * timeScaleSeconds / (timeScaleSeconds + second)) / (n + shrinkageMaps)',
                            'sign': '+1 if opposite historical side lost first, -1 if own side lost first',
                            'draft': 'mean over five fixed slots A minus mean over five fixed slots B, round to 12 decimals',
                            'missing': 'empty hero contributes zero; if either entire five has no history, contrast is zero',
                            'counts': 'one observation per eligible map per hero; diagnostics only',
                            'receiptBeforeStart': 'separate coverage audit; not required in this retrospective experiment'},
            'windows': list(windows.values()), 'fit': parent['fit'] | {'models': MODELS},
            'calibration': parent['calibration'] | {'models': MODELS}, 'parityTolerance': parent['parityTolerance'],
            'evaluation': parent['evaluation'], 'sampleFloors': parent['sampleFloors'], 'partitions': partitions, 'maps': output}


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
        require(plan == read_pinned(PLAN, PLAN_SHA), 'Frozen first tower plan differs')
    print(json.dumps(plan['partitions']))
