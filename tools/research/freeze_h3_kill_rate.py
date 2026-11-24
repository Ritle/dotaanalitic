"""Freeze retrospective kill-rate inputs for the paired H2 development experiment."""
import argparse
import json
from collections import defaultdict
from math import fsum
from pathlib import Path

from audit_h3_role_practice import WINDOW_US, micros
from audit_h3_training_profiles import index
from audit_wallachia_client_stats import read_pinned, require
from freeze_h3_first_tower import PLAN as COHORT, PLAN_SHA as COHORT_SHA

HISTORY = '.tools/s3-04-h3-kill-history-r2.json'
COVERAGE = 'docs/evidence/s3-04-h3-kill-history-coverage.json'
PINS = {COHORT.as_posix(): COHORT_SHA, HISTORY: '3f7e05b7f05eae22f605971de1dfe978e7c87f414d4d71426c0e55bcffbd5e1d',
        COVERAGE: 'd545b4c98f00ad1f2a2262abbf2924c73ec85ed115b03e6a39e586dbe4be6d3c'}
PLAN = Path('docs/evidence/s3-04-h3-kill-rate-plan.json')
PLAN_SHA = '282048c0e80d473b9ec62564a9cd2be0f4aadb3a231c04b64c1e60471635af3b'
FEATURE = 'killsPer10MinutesDelta'
MODELS = ['H2', 'H2_with_hero_kill_rate']


def ordered_picks(players, side):
    ordered = sorted(players, key=lambda p: p['slot'])
    require([p['slot'] for p in ordered] == [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
            and len({p['heroId'] for p in ordered}) == 10 and side in ('radiant', 'dire'), 'Invalid draft')
    return ordered if side == 'radiant' else ordered[5:] + ordered[:5]


def hero_rate(history, cutoff, series):
    kills = elapsed = count = 0
    for start, end, previous, value in history:
        if value is not None and previous and previous != series and cutoff - WINDOW_US <= start < end < cutoff:
            kills += value
            elapsed += end - start
            count += 1
    return count, kills * 600_000_000 / elapsed if count else None


def draft_delta(slots):
    require(len(slots) == 10, 'Expected ten slots')
    sides = [[rate for _, rate in five if rate is not None] for five in (slots[:5], slots[5:])]
    if not all(sides):
        return None
    a, b = sides
    return round(fsum(a) / len(a) - fsum(b) / len(b), 12)


def build():
    parent = read_pinned(COHORT, COHORT_SHA)
    coverage = read_pinned(COVERAGE, PINS[COVERAGE])
    history = read_pinned(HISTORY, PINS[HISTORY])
    require(coverage['revisionSha256'] == PINS[HISTORY] and history['syntheticOnly'] is False
            and parent['scope'] == 'retrospective_exposed_development_only'
            and parent['featureOrder'][:2] == ['eloLogit', 'observedHeroPracticeLog90Delta']
            and parent['baselineFeatureCount'] == 2, 'Unexpected source or baseline')
    maps = index(history['maps'])
    by_hero = defaultdict(list)
    for m in maps.values():
        require(m['isPro'] is True, 'Unexpected nonprofessional map')
        start, end = int(m['startedAtUs']), int(m['completedAtUs'])
        for p in ordered_picks(m['players'], 'radiant'):
            by_hero[p['heroId']].append((start, end, m['seriesId'], p['kills']))
    output = []
    for base in parent['maps']:
        m = maps[base['matchId']]
        cutoff = int(m['startedAtUs'])
        require(micros(base['startedAt']) == cutoff and m['seriesId']
                and json.loads(base['seriesKey']) == ['opendota', m['seriesId']], 'Target binding differs')
        slots = [hero_rate(by_hero[p['heroId']], cutoff, m['seriesId'])
                 for p in ordered_picks(m['players'], base['teamASide'])]
        delta = draft_delta(slots)
        row = {k: base[k] for k in ('matchId', 'startedAt', 'seriesKey', 'window', 'teamASide', 'inWholeSeriesComparison')}
        output.append(row | {'historyCountsAB': [n for n, _ in slots], 'killRateDelta': delta,
                             'inputs': base['inputs'][:2] + [0 if delta is None else delta]})
    partitions = {}
    for name, p in parent['partitions'].items():
        block = [r for r in output if r['window'] == name]
        whole = [r for r in block if r['inWholeSeriesComparison']]
        counts = coverage['windows'][name]
        require(len(block) == counts['targets']['maps'] == p['h2Eligible']
                and sum(r['killRateDelta'] is not None for r in block) == counts['retrospectiveBothSides']['maps']
                and sum(min(r['historyCountsAB']) > 0 for r in block) == counts['retrospectiveAllTen']['maps']
                and len(whole) == p['wholeSeriesComparisonMaps']
                and len({r['seriesKey'] for r in whole}) == p['wholeObservedSeries'], 'Window membership or coverage differs')
        partitions[name] = {k: p[k] for k in ('plannedTargets', 'h2Eligible', 'wholeSeriesComparisonMaps', 'wholeObservedSeries')} | {
            'allTenObserved': sum(min(r['historyCountsAB']) > 0 for r in whole),
            'missingDelta': sum(r['killRateDelta'] is None for r in whole)}
    return {'format': 'h3-kill-rate-comparison-plan-v1', 'inputs': PINS,
            **{k: parent[k] for k in ('scope', 'independentTest', 'trainingPerformed', 'scoringPerformed', 'deployable',
                                       'baselineFeatureCount', 'verifiedLabelsSha256ForLaterFit', 'windows',
                                       'parityTolerance', 'evaluation', 'sampleFloors')},
            'featureOrder': parent['featureOrder'][:2] + [FEATURE],
            'featureRule': {'history': '90 days inclusive at left; completed strictly before target; other known series only',
                            'availability': 'retrospective pro maps pooled across patches; no as-of availability claim',
                            'hero': '600 * sum(known kills) / sum(duration seconds for the same observations)',
                            'draft': 'mean of observed hero rates on A minus mean on B; rounded to 12 decimals',
                            'missing': 'missing counts excluded, observed zero retained; empty side yields null delta and neutral model input 0'},
            'fit': parent['fit'] | {'models': MODELS}, 'calibration': parent['calibration'] | {'models': MODELS},
            'partitions': partitions, 'maps': output}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    mode = parser.parse_args().mode
    plan = build()
    if mode == 'write':
        with PLAN.open('x', encoding='utf8', newline='\n') as out:
            head = {k: v for k, v in plan.items() if k != 'maps'}
            out.write(json.dumps(head, indent=2)[:-2] + ',\n  "maps": [\n')
            out.write(',\n'.join('    ' + json.dumps(row, allow_nan=False) for row in plan['maps']) + '\n  ]\n}\n')
    else:
        require(plan == read_pinned(PLAN, PLAN_SHA), 'Frozen kill rate plan differs')
    print(json.dumps(plan['partitions']))
