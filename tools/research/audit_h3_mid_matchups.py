"""Coverage of previous professional mid-vs-mid hero pairs in the exposed H2 drafts."""
import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path

from audit_h3_role_practice import HISTORY, INPUTS, WINDOW_US, micros
from audit_h3_training_profiles import count_coverage, index
from audit_wallachia_client_stats import read_pinned, require
from review_h3_expected_positions import LEDGER, MODES, PINS, SLOTS, WINDOWS, load_inputs

ARCHIVE = Path('.tools/h3-mid-history-lanes-r1.json')
ARCHIVE_SHA = '43453ec0fe3794a78ef0895cbdf5dea0cb3978e178ce9f3d67175f5de22fee23'
REPORT = Path('docs/evidence/s3-04-h3-mid-matchup-coverage.json')
MODES_PLUS = (*MODES, 'retrospectiveRolesTimelyHistory')
RETEST = Path('.tools/v1-retest-collection-20261106')
PINS_MID = PINS | {k: INPUTS[k] for k in (HISTORY, LEDGER.as_posix())}


def write_new(path, data):
    with path.open('x', encoding='utf8', newline='\n') as f:
        json.dump(data, f, separators=(',', ':'), allow_nan=False)
        f.write('\n')


def history_input():
    data = read_pinned(HISTORY, PINS_MID[HISTORY])
    require(data['syntheticOnly'] is False and all(r['isPro'] is True for r in data['maps']), 'Expected real pro maps')
    return index(data['maps'])


def archived_attempts():
    attempts = defaultdict(list)
    for path in sorted((RETEST / 'store/outcomes').glob('*.json')):
        attempts[path.name.removeprefix('map-').split('.')[0]].append(path)
    return attempts


def raw_receipt(mid, h, attempts):
    filename = f'map-{mid}.json'
    candidates = [Path('.tools/v1-historical-collection-20261106/store/records') / filename,
                  RETEST / 'cache' / filename, RETEST / 'store/cached' / filename, *attempts[mid]]
    for path in candidates:
        if not path.exists():
            continue
        obj = json.loads(path.read_bytes())
        obs = (obj.get('record') or {}).get('observation') or obj.get('observation') or obj
        src = obs.get('source', {})
        if src.get('payloadSha256') != h['receiptSha256']:
            continue
        body = obs['rawBody']
        require(hashlib.sha256(body.encode()).hexdigest() == h['receiptSha256'] and
                src['provider'] == 'opendota' and src['endpoint'] == '/matches/' + mid, 'Receipt mismatch')
        raw = json.loads(body)
        members = sorted(raw['players'], key=lambda p: p['player_slot'])
        require(str(raw['match_id']) == mid and [(p['player_slot'], p['hero_id']) for p in members]
                == [(p['slot'], p['heroId']) for p in h['players']], 'Draft differs from historical receipt')
        return raw
    return None


def archive_more():
    """Store only ten lane codes for archive receipts that match the frozen draft byte for byte."""
    maps, _, _, _ = load_inputs()
    history = history_input()
    attempts = archived_attempts()
    rows = {}
    for mid in sorted(history.keys() - maps.keys(), key=int):
        h = history[mid]
        if not h['seriesId']:
            continue
        raw = raw_receipt(mid, h, attempts)
        if raw is not None:
            members = sorted(raw['players'], key=lambda p: p['player_slot'])
            rows[mid] = {'sha': h['receiptSha256'], 'lanes': [p.get('lane_role') for p in members]}
    write_new(ARCHIVE, {'format': 'h3-mid-history-lanes-v1', 'inputs': PINS_MID, 'maps': rows})
    print('Additional lane receipts:', len(rows))


def pair(heroes, positions):
    require(len(heroes) == len(positions) == 10, 'Expected ten native slots')
    sides = [[h for h, pos in zip(hs, ps, strict=True) if pos == 2]
             for hs, ps in ((heroes[:5], positions[:5]), (heroes[5:], positions[5:]))]
    return (sides[0][0], sides[1][0]) if all(len(s) == 1 for s in sides) else None


def history_index(maps, history, extra):
    observed, possible = defaultdict(list), defaultdict(list)
    counts = defaultdict(int)
    for mid, h in history.items():
        if not h['seriesId']:
            counts['unknownSeries'] += 1
            continue
        require([p['slot'] for p in h['players']] == SLOTS, 'Invalid native slots')
        heroes = [p['heroId'] for p in h['players']]
        require(len(set(heroes)) == 10 and all(type(v) is int and v > 0 for v in heroes), 'Invalid hero draft')
        start, end, fetched = (int(h[k]) for k in ('startedAtUs', 'completedAtUs', 'fetchedAtUs'))
        require(start < end <= fetched, 'Invalid history clocks')
        entry = (mid, h['seriesId'], start, end, fetched)
        lanes = []
        if mid in maps:
            m = maps[mid]
            require(m['sha'] == h['receiptSha256'] and micros(m['fetchedAt']) == fetched and
                    micros(m['startedAt']) == start and [p['heroId'] for p in m['members']] == heroes,
                    'Lane snapshot and professional map differ')
            lanes = [p['laneRole'] for p in m['members']]
        elif mid in extra:
            require(extra[mid]['sha'] == h['receiptSha256'], 'Additional receipt differs')
            lanes = extra[mid]['lanes']
        if len(lanes) != 10 or not all(type(p) is int and 1 <= p <= 4 for p in lanes):
            counts['missingCompleteLaneCodes'] += 1
            for a in heroes[:5]:
                for b in heroes[5:]:
                    possible[tuple(sorted((a, b)))].append(entry)
            continue
        duel = pair(heroes, lanes)
        if duel:
            observed[tuple(sorted(duel))].append(entry)
            counts['uniqueMidBothSides'] += 1
        else:
            counts['completeButAmbiguous'] += 1
    return observed, possible, dict(counts)


def prior_ids(indexed, duel, mid, series, cutoff, timely):
    if duel is None:
        return []
    return sorted((pid for pid, grp, start, end, fetched in indexed.get(tuple(sorted(duel)), ())
                   if pid != mid and grp != series and cutoff - WINDOW_US <= start and end < cutoff
                   and (not timely or fetched < cutoff)), key=int)


def build():
    maps, meta, targets, groups = load_inputs()
    history = history_input()
    ledger = read_pinned(LEDGER.as_posix(), PINS_MID[LEDGER.as_posix()])
    require(ledger['inputs'] == PINS and ledger['predictions'].keys() == maps.keys(), 'Different expected positions')
    extra = read_pinned(ARCHIVE, ARCHIVE_SHA)
    require(extra['format'] == 'h3-mid-history-lanes-v1' and extra['inputs'] == PINS_MID and
            extra['maps'].keys() <= history.keys() - maps.keys(), 'Different supplemental archive')
    observed, possible, counts = history_index(maps, history, extra['maps'])
    rows, included = [], defaultdict(lambda: defaultdict(set))
    for mid, m in maps.items():
        heroes = [p['heroId'] for p in m['members']]
        cutoff = micros(m['startedAt'])
        window, series = targets[mid]['window'], meta[mid]['sourceSeriesId']
        require(history[mid]['seriesId'] == series and micros(meta[mid]['completedAt']) ==
                int(history[mid]['completedAtUs']), 'Target history differs')
        row = {'matchId': mid, 'window': window}
        for mode in MODES_PLUS:
            source = mode if mode in MODES else 'retrospective'
            duel = pair(heroes, [p['role'] for p in ledger['predictions'][mid][source]])
            known = prior_ids(observed, duel, mid, series, cutoff, mode != 'retrospective')
            missing = prior_ids(possible, duel, mid, series, cutoff, mode != 'retrospective')
            row[mode] = {'expectedMidHeroesRadiantDire': duel and list(duel), 'priorMidMaps': known,
                         'additionalOpposingMapsWithUnknownLanes': len(missing)}
            for group in ('all', window):
                sets = included[group, mode]
                sets['targets'].add(mid)
                if duel:
                    sets['twoExpectedMids'].add(mid)
                if known:
                    sets['observedMatchup'].add(mid)
                if len(known) >= 3:
                    sets['atLeastThreePriorMaps'].add(mid)
                if known or missing:
                    sets['upperBoundIncludingMissingLanes'].add(mid)
        rows.append(row)
    measures = ('targets', 'twoExpectedMids', 'observedMatchup', 'atLeastThreePriorMaps', 'upperBoundIncludingMissingLanes')
    coverage = {w: {mode: {metric: count_coverage(included[w, mode][metric], groups) for metric in measures}
                    for mode in MODES_PLUS} for w in ('all', *WINDOWS)}
    return {'format': 'h3-mid-matchup-coverage-v1', 'scope': 'exposed_h2_development_only', 'inputs': PINS_MID,
            'additionalLaneArchiveSha256': ARCHIVE_SHA, 'lookbackDays': 90,
            'sameSeriesExcluded': True, 'historicalSideSwapAllowed': True, 'historyMaps': len(history),
            'additionalLaneReceipts': len(extra['maps']), 'historyCoverage': counts, 'coverage': coverage,
            'maps': sorted(rows, key=lambda r: int(r['matchId']))}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['capture', 'write', 'verify'])
    mode = parser.parse_args().mode
    if mode == 'capture':
        archive_more()
    else:
        report = build()
        if mode == 'write':
            with REPORT.open('x', encoding='utf8', newline='\n') as out:
                head = {k: v for k, v in report.items() if k != 'maps'}
                out.write(json.dumps(head, indent=2)[:-2] + ',\n  "maps": [\n')
                out.write(',\n'.join('    ' + json.dumps(r) for r in report['maps']) + '\n  ]\n}\n')
        else:
            require(json.loads(REPORT.read_bytes()) == report, 'Different frozen coverage')
        print(json.dumps(report['coverage']['all']))
