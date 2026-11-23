"""Freeze and evaluate expected positions on the exposed H2 development targets."""
import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta
import hashlib
import json
from pathlib import Path

from audit_h3_training_profiles import count_coverage, index
from audit_wallachia_client_stats import as_instant, read_pinned, require

SOURCE = '.tools/h3-role-lane-sources-r1.json'
META = '.tools/s304-r2-metadata-r1.json'
TARGETS = 'docs/evidence/s3-04-h3-pair-coverage.json'
PINS = {SOURCE: '8a9274598eefe128f909196510f9b88d84018f7e6ea89390c10eb0ce8700f89f',
        META: '24bd5a3261e755527e1111f9c9a32fe8b69676e6948551c7075e2eb5788a3ce7',
        TARGETS: 'fb8251946eab6d38a7853f85829b82afd8207f87fba9b4488e8edc4d3be84a6d'}
LEDGER = Path('.tools/h3-expected-positions-r1.json')
REPORT = Path('docs/evidence/s3-04-h3-expected-positions.json')
MODES = ('retrospective', 'receiptBeforeStart')
WINDOWS = ('train', 'validation', 'calibration', 'development_test')
LOOKBACK = timedelta(days=90)
MAX_MAPS = 20
ROLES = {1, 2, 3, 4, 5}
SLOTS = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]


def reference(members):
    positions = [p['estimated'] for p in members]
    if (all(type(r) is int for r in positions) and
            set(positions[:5]) == ROLES and set(positions[5:]) == ROLES):
        return positions
    return [None] * 10


@dataclass(frozen=True)
class Prior:
    match_id: str
    series: str
    start: datetime
    end: datetime
    fetched: datetime
    role: int | None


def suggest(history, series, cutoff, timely):
    candidates = [p for p in history if p.series != series and cutoff - LOOKBACK <= p.start
                  and p.end < cutoff and (not timely or p.fetched < cutoff)]
    candidates.sort(key=lambda p: (p.start, int(p.match_id)), reverse=True)
    votes = Counter(p.role for p in candidates[:MAX_MAPS] if p.role is not None)
    used = sum(votes.values())
    role = next((pos for pos, n in votes.items() if 2 * n > used), None)
    return {'role': role, 'observations': used}


def load_inputs():
    src = read_pinned(SOURCE, PINS[SOURCE])
    target_report = read_pinned(TARGETS, PINS[TARGETS])
    require(src['targetsSha'] == PINS[TARGETS] and target_report['scope'] == 'exposed_development_only',
            'Unexpected cohort')
    maps, targets = index(src['maps']), index(target_report['rows'])
    metadata = index(read_pinned(META, PINS[META]))
    require(maps.keys() == targets.keys(), 'Unexpected target membership')
    groups = defaultdict(set)
    for mid, m in metadata.items():
        if m['seriesProvider'] and m['sourceSeriesId']:
            groups[(m['seriesProvider'], m['sourceSeriesId'])].add(mid)
    for mid, m in maps.items():
        meta, target = metadata[mid], targets[mid]
        series = (meta['seriesProvider'], meta['sourceSeriesId'])
        require(series[0] == 'opendota' and series[1] and list(series) == json.loads(target['seriesKey'])
                and target['window'] in WINDOWS, 'Unbound series or partition')
        require(m['startedAt'] == meta['startedAt'] and as_instant(m['startedAt']) < as_instant(meta['completedAt'])
                <= as_instant(m['fetchedAt']), 'Invalid map clocks')
        require([p['slot'] for p in m['members']] == SLOTS and
                len({p['playerId'] for p in m['members']}) == 10, 'Unexpected roster')
    return maps, metadata, targets, groups


def freeze(maps, metadata):
    starts = sorted(maps, key=lambda mid: (as_instant(maps[mid]['startedAt']), int(mid)))
    finishes = sorted(starts, key=lambda mid: as_instant(metadata[mid]['completedAt']))
    history, predictions = defaultdict(list), {}
    finished = 0
    for mid in starts:
        cutoff = as_instant(maps[mid]['startedAt'])
        while finished < len(finishes) and as_instant(metadata[finishes[finished]]['completedAt']) < cutoff:
            previous = finishes[finished]
            m, meta = maps[previous], metadata[previous]
            for member, role in zip(m['members'], reference(m['members']), strict=True):
                history[member['playerId']].append(Prior(previous, meta['sourceSeriesId'], as_instant(m['startedAt']),
                    as_instant(meta['completedAt']), as_instant(m['fetchedAt']), role))
            finished += 1
        # The expected position uses only the selected player's identity from the target lineup.
        players = [p['playerId'] for p in maps[mid]['members']]
        predictions[mid] = {mode: [suggest(history[pid], metadata[mid]['sourceSeriesId'], cutoff,
                                             mode == 'receiptBeforeStart') for pid in players] for mode in MODES}
    return {'format': 'h3-expected-position-ledger-v1', 'inputs': PINS, 'lookbackDays': LOOKBACK.days,
            'maxMapsPerPlayer': MAX_MAPS, 'rule': 'strict_majority_of_available_positions', 'predictions': predictions}


def agreement(correct, compared):
    return {'correct': correct, 'compared': compared, 'agreement': correct / compared if compared else None}


def score(ids, mode, ledger, maps, groups):
    possible, picked, compared, correct = 10 * len(ids), 0, 0, 0
    matrix = [[0] * 5 for _ in range(5)]  # OpenDota reference row, estimated column
    strata = {'oneOrTwo': [0, 0], 'threeOrMore': [0, 0]}
    sets = {k: set() for k in ('oneOrMore', 'tenSuggested', 'twoValidFives', 'validAndCompared', 'allTenAgree')}
    reference_slots = 0
    for mid in ids:
        actual = reference(maps[mid]['members'])
        guesses = ledger['predictions'][mid][mode]
        roles = [g['role'] for g in guesses]
        available = sum(r is not None for r in roles)
        picked += available
        reference_slots += sum(r is not None for r in actual)
        if available:
            sets['oneOrMore'].add(mid)
        if available == 10:
            sets['tenSuggested'].add(mid)
        if set(roles[:5]) == ROLES and set(roles[5:]) == ROLES:
            sets['twoValidFives'].add(mid)
            if actual[0] is not None:
                sets['validAndCompared'].add(mid)
            if roles == actual:
                sets['allTenAgree'].add(mid)
        for g, label in zip(guesses, actual, strict=True):
            role = g['role']
            if role is None or label is None:
                continue
            hit = int(label == role)
            compared += 1
            correct += hit
            matrix[label-1][role-1] += 1
            pair = strata['threeOrMore' if g['observations'] >= 3 else 'oneOrTwo']
            pair[0] += hit
            pair[1] += 1
    return {'targets': len(ids), 'slots': possible, 'referenceSlots': reference_slots, 'suggestedSlots': picked,
            'individual': agreement(correct, compared), 'byPriorSample': {k: agreement(*v) for k,v in strata.items()},
            'confusionRowsReference': matrix, 'mapCoverage': {k: count_coverage(v, groups) for k,v in sets.items()}}


def main(mode):
    maps, metadata, targets, groups = load_inputs()
    frozen = freeze(maps, metadata)
    if mode == 'freeze':
        with LEDGER.open('x', encoding='utf8', newline='\n') as out:
            json.dump(frozen, out, separators=(',', ':'))
            out.write('\n')
        return
    raw = LEDGER.read_bytes()
    captured = json.loads(raw)
    require(captured == frozen, 'Frozen predictions differ')
    report = {'format': 'h3-expected-position-agreement-v1', 'inputs': PINS,
              'predictionLedgerSha256': hashlib.sha256(raw).hexdigest(), 'scope': 'exposed_development_only',
              'reference': 'complete_opendota_postgame_position_est', 'cutoff': 'map_start_proxy',
              'cohorts': {w: {m: score([mid for mid,t in targets.items() if w == 'all' or t['window'] == w],
                                       m, captured, maps, groups) for m in MODES} for w in ('all', *WINDOWS)}}
    if mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            json.dump(report, out, indent=2)
            out.write('\n')
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Role evaluation changed')
    print(json.dumps({m: report['cohorts']['all'][m]['individual'] for m in MODES}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['freeze','write','verify'])
    main(parser.parse_args().mode)
