"""Compare observed player-on-hero practice with the subset on the frozen expected position."""
import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path

from audit_h3_training_profiles import count_coverage, index
from audit_wallachia_client_stats import read_pinned, require
from export_h3_pair_history import micros
from review_h3_expected_positions import LEDGER, MODES, PINS, ROLES, WINDOWS, load_inputs, reference

FEATURES = '.tools/s304-hero-dataset-r1/features.json'
HISTORY = '.tools/s3-04-h3-pair-history.json'
INPUTS = {
    **PINS,
    FEATURES: 'cf90f79e27efda760848e2bfa47f5a081cc0c5c9c282b24e9bc58dd53832e934',
    HISTORY: 'afb07045ac57e8f9178d08b9be0dcfa8add182592c03b975cdbfed50d659360d',
    LEDGER.as_posix(): 'dde01501d5b67f7fbcff5f79e71ce005a7f91fb1570761efe96999711bdceb16',
}
REPORT = Path('docs/evidence/s3-04-h3-role-practice-coverage.json')
WINDOW_US = 90 * 86400 * 1000000


def identity(member):
    return member['playerId'], member['accountId'], member['heroId']


def slot_counts(player, mid, cutoff, expected, history, positions, timely):
    prior = player['matchIds']
    require(len(prior) == len(set(prior)) == player['nRaw'], 'Duplicate or missing H2 observation')
    counts = Counter()
    for prev in prior:
        h = history[prev]
        require(prev != mid and h['isPro'] is True and cutoff - WINDOW_US <= int(h['startedAtUs'])
                < int(h['completedAtUs']) < cutoff, 'Ineligible H2 practice map')
        if timely and int(h['fetchedAtUs']) >= cutoff:
            continue
        counts['allRoles'] += 1
        if prev in positions:
            role = positions[prev][identity(player)]
        else:
            role = None
        if role is None:
            counts['unknownHistoricalPosition'] += 1
        elif expected is None:
            counts['unknownExpectedPosition'] += 1
        elif role == expected:
            counts['samePosition'] += 1
        else:
            counts['otherPosition'] += 1
    return counts


def classify(slots, roles):
    """Both sides are in native slot order, independent of A/B orientation."""
    sets = []
    valid = all(set(side) == ROLES for side in (roles[:5], roles[5:]))
    if valid:
        sets.append('twoValidExpectedFives')
    for name in ('allRoles', 'samePosition'):
        seen = [s[name] > 0 for s in slots]
        if any(seen[:5]) and any(seen[5:]):
            sets.append(name + 'BothSidesRepresented')
        if all(seen):
            sets.append(name + 'AllTen')
            if valid and name == 'samePosition':
                sets.append('allTenWithValidExpectedFives')
    return sets


def practice_inputs():
    maps, _, targets, groups = load_inputs()
    ledger = read_pinned(LEDGER.as_posix(), INPUTS[LEDGER.as_posix()])
    require(ledger['inputs'] == PINS and ledger['predictions'].keys() == maps.keys(), 'Different frozen targets')
    features = index([r for r in read_pinned(FEATURES, INPUTS[FEATURES])['rows'] if r['originalPairedEligible']
                      and r['nominalWindow'] in WINDOWS])
    require(features.keys() == maps.keys(), 'Different H2 cohort')
    export = read_pinned(HISTORY, INPUTS[HISTORY])
    require(export['syntheticOnly'] is False, 'Expected real history')
    history = index(export['maps'])
    positions = {}
    for mid, m in maps.items():
        h = history[mid]
        require(m['sha'] == h['receiptSha256'] and micros(m['fetchedAt']) == int(h['fetchedAtUs']),
                'Role from different receipt')
        positions[mid] = {identity(p): role for p, role in zip(m['members'], reference(m['members']), strict=True)}

    return maps, targets, groups, ledger, features, history, positions


def build():
    maps, targets, groups, ledger, features, history, positions = practice_inputs()
    observations = defaultdict(Counter)
    slot_coverage = defaultdict(Counter)
    map_sets = defaultdict(lambda: defaultdict(set))
    for mid, m in maps.items():
        row = features[mid]
        feature = row['feature']
        cutoff = micros(m['startedAt'])
        window = targets[mid]['window']
        require(row['nominalWindow'] == window and row['seriesKey'] == targets[mid]['seriesKey']
                and int(feature['scenario']['cutoffAtUs']) == cutoff, 'Scenario/partition mismatch')
        players = {identity(p): p for p in feature['teamA'] + feature['teamB']}
        require(players.keys() == positions[mid].keys() and len(players) == 10, 'Player/account/hero mismatch')
        for mode in MODES:
            roles = [p['role'] for p in ledger['predictions'][mid][mode]]
            slots = [slot_counts(players[identity(p)], mid, cutoff, role, history, positions,
                                 mode == 'receiptBeforeStart') for p, role in zip(m['members'], roles, strict=True)]
            for cohort in (window, 'all'):
                key = cohort, mode
                for s in slots:
                    observations[key].update(s)
                    slot_coverage[key].update(k for k in ('allRoles', 'samePosition') if s[k])
                map_sets[key]['targets'].add(mid)
                for label in classify(slots, roles):
                    map_sets[key][label].add(mid)

    partitions = {}
    for window in ('all', *WINDOWS):
        partitions[window] = {}
        for mode in MODES:
            key = window, mode
            counts = observations[key]
            categories = ('samePosition', 'otherPosition', 'unknownExpectedPosition', 'unknownHistoricalPosition')
            require(counts['allRoles'] == sum(counts[k] for k in categories), 'Practice count mismatch')
            sets = map_sets[key]
            names = ('targets', 'allRolesBothSidesRepresented', 'allRolesAllTen', 'twoValidExpectedFives',
                     'samePositionBothSidesRepresented', 'samePositionAllTen', 'allTenWithValidExpectedFives')
            partitions[window][mode] = {
                'practiceObservations': {k: counts[k] for k in ('allRoles', *categories)},
                'playerSlotsWithPractice': {k: slot_coverage[key][k] for k in ('allRoles', 'samePosition')},
                'coverage': {k: count_coverage(sets[k], groups) for k in names},
            }
    return {'format': 'h3-role-practice-coverage-v1', 'scope': 'exposed_h2_development_only',
            'inputs': INPUTS, 'lookbackDays': 90, 'partitions': partitions}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    args = parser.parse_args()
    report = build()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as f:
            json.dump(report, f, indent=2)
            f.write('\n')
    else:
        require(json.loads(REPORT.read_bytes()) == report, 'Stored report differs')
    print(json.dumps(report['partitions']['all']))
