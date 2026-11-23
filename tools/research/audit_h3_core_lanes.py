"""Coverage of carry versus enemy offlaner on the same side lane in the exposed H2 corpus."""
import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path

from audit_h3_mid_matchups import (ARCHIVE, ARCHIVE_SHA, MODES_PLUS, PINS_MID, archived_attempts,
                                  history_input, raw_receipt, write_new)
from audit_h3_role_practice import micros
from audit_h3_side_lanes import LANES, REPORT as DUOS, observed_matchups, prior_maps
from audit_h3_training_profiles import count_coverage, index
from audit_wallachia_client_stats import read_pinned, require
from review_h3_expected_positions import LEDGER, MODES, PINS, ROLES, SLOTS, WINDOWS, load_inputs

POSITIONS = Path('.tools/h3-core-lane-positions-r1.json')
POSITIONS_SHA = '66ac6fade118de073615fcc0b1adf424160d20d970a6fbd944a178c3147d1d43'
DUOS_SHA = '7c6dbc48aa4d01acb82cbd7f386c108a61e214641f9e9ba59eb5ed5224bf7517'
REPORT = Path('docs/evidence/s3-04-h3-core-lane-coverage.json')


def capture():
    lanes = read_pinned(ARCHIVE, ARCHIVE_SHA)['maps']
    history, attempts = history_input(), archived_attempts()
    rows = {}
    for mid, entry in lanes.items():
        raw = raw_receipt(mid, history[mid], attempts)
        require(raw is not None and entry['sha'] == history[mid]['receiptSha256'], 'Missing pinned lane receipt')
        players = sorted(raw['players'], key=lambda p: p['player_slot'])
        require([p.get('lane_role') for p in players] == entry['lanes'], 'Historical lane codes differ')
        rows[mid] = [p.get('position_est') for p in players]
    write_new(POSITIONS, {'format': 'h3-core-lane-positions-v1', 'laneArchiveSha256': ARCHIVE_SHA, 'maps': rows})


def core_lanes(heroes, roles, lanes=None):
    """Expected only from suggested roles; historical observations also require core lane codes."""
    require(len(heroes) == len(roles) == 10, 'Expected ten slots')
    if lanes is not None:
        require(len(lanes) == 10, 'Invalid lane vector')
        if not (all(type(r) is int for r in roles) and set(roles[:5]) == set(roles[5:]) == ROLES):
            return [(None, 'incompletePositions')] * 2
    result = []
    for safe, off in ((range(5), range(5, 10)), (range(5, 10), range(5))):
        carry = [i for i in safe if roles[i] == 1]
        offlaner = [i for i in off if roles[i] == 3]
        if len(carry) > 1 or len(offlaner) > 1:
            result.append((None, 'duplicateRole'))
        elif not carry or not offlaner:
            result.append((None, 'missingRole'))
        else:
            c, o = carry[0], offlaner[0]
            if lanes is not None and any(type(lanes[i]) is not int or lanes[i] not in (1, 2, 3, 4) for i in (c, o)):
                result.append((None, 'unknownCoreLane'))
            elif lanes is not None and (lanes[c], lanes[o]) != (1, 3):
                result.append((None, 'outsideExpectedLane'))
            else:
                result.append(((heroes[c], heroes[o]), 'identified'))
    return result


def source_index(maps, history, extra, positions):
    indexed, targets, duos = defaultdict(list), {}, {}
    counts = Counter()
    require(positions.keys() == extra.keys() <= history.keys() - maps.keys(), 'Different supplemental membership')
    for mid, h in history.items():
        if not h['seriesId']:
            counts['unknownSeriesMaps'] += 1
            continue
        heroes = [p['heroId'] for p in h['players']]
        require([p['slot'] for p in h['players']] == SLOTS and len(set(heroes)) == 10 and
                all(type(v) is int and v > 0 for v in heroes), 'Invalid professional draft')
        start, end, fetched = (int(h[k]) for k in ('startedAtUs', 'completedAtUs', 'fetchedAtUs'))
        require(start < end <= fetched, 'Invalid receipt clocks')
        if mid in maps:
            m = maps[mid]
            require(m['sha'] == h['receiptSha256'] and micros(m['startedAt']) == start and
                    micros(m['fetchedAt']) == fetched and [p['heroId'] for p in m['members']] == heroes,
                    'Role snapshot differs from the professional receipt')
            roles = [p['estimated'] for p in m['members']]
            lanes = [p['laneRole'] for p in m['members']]
        elif mid in extra:
            require(extra[mid]['sha'] == h['receiptSha256'], 'Supplement refers to a different receipt')
            roles, lanes = positions[mid], extra[mid]['lanes']
        else:
            counts['mapsWithoutSnapshot'] += 1
            continue
        observed = core_lanes(heroes, roles, lanes)
        targets[mid] = observed
        lineups = observed_matchups(heroes, lanes)
        for (key, status), (duel, _) in zip(observed, lineups, strict=True):
            counts[status + 'Lanes'] += 1
            if key is not None:
                indexed[key].append((mid, h['seriesId'], start, end, fetched))
                duos[mid, key] = duel
    return indexed, targets, duos, counts


def build():
    maps, meta, targets, series_groups = load_inputs()
    history = history_input()
    extra = read_pinned(ARCHIVE, ARCHIVE_SHA)['maps']
    positions = read_pinned(POSITIONS, POSITIONS_SHA)
    require(positions['laneArchiveSha256'] == ARCHIVE_SHA, 'Different lane archive')
    indexed, observed, duos, diagnostics = source_index(maps, history, extra, positions['maps'])
    baseline = index(read_pinned(DUOS, DUOS_SHA)['maps'])
    ledger = read_pinned(LEDGER, PINS_MID[LEDGER.as_posix()])
    require(ledger['inputs'] == PINS and ledger['predictions'].keys() == baseline.keys() == maps.keys(),
            'Target membership differs')
    included = defaultdict(lambda: defaultdict(set))
    rows = []
    for mid in sorted(maps, key=int):
        m = maps[mid]
        series, window = meta[mid]['sourceSeriesId'], targets[mid]['window']
        require(history[mid]['seriesId'] == series and window == baseline[mid]['window'], 'Target binding differs')
        cutoff = micros(m['startedAt'])
        heroes = [p['heroId'] for p in m['members']]
        row = {'matchId': mid, 'window': window}
        for mode in MODES_PLUS:
            role_mode = mode if mode in MODES else 'retrospective'
            roles = [p['role'] for p in ledger['predictions'][mid][role_mode]]
            expected = core_lanes(heroes, roles)
            entries = {}
            for name, (key, status), (actual, layout) in zip(LANES, expected, observed[mid], strict=True):
                ids = prior_maps(indexed.get(key, ()), mid, series, cutoff, mode != 'retrospective')
                quartet = baseline[mid][mode][name]['expectedSafeOffDuos']
                expected_duos = tuple(tuple(pair) for pair in quartet) if quartet else None
                changed = [pid for pid in ids if expected_duos and duos[pid, key] and duos[pid, key] != expected_duos]
                entries[name] = {'expectedCarryOff': list(key) if key else None, 'expectedStatus': status,
                                 'priorMatchIds': ids, 'differentSupport2v2Ids': changed, 'targetLayoutAudit': layout,
                                 'targetAgreementAudit': key == actual if key and actual else None}
            row[mode] = entries
            expected_n = sum(e['expectedCarryOff'] is not None for e in entries.values())
            sizes = [len(e['priorMatchIds']) for e in entries.values()]
            exact = any(e['priorMatchIds'] for e in baseline[mid][mode].values())
            core = max(sizes) > 0
            flags = {'targets': True, 'anyExpected': expected_n > 0, 'bothExpected': expected_n == 2,
                     'anyCoreHistory': core, 'bothCoreHistory': min(sizes) > 0, 'bothThreeOrMore': min(sizes) >= 3,
                     'anyChangedSupport': any(e['differentSupport2v2Ids'] for e in entries.values()),
                     'exactOnly': exact and not core, 'coreOnly': core and not exact, 'bothMethods': core and exact}
            for group in (window, 'all'):
                for k, present in flags.items():
                    ids = included[group, mode][k]
                    if present:
                        ids.add(mid)
        rows.append(row)
    coverage = {w: {mode: {k: count_coverage(ids, series_groups) for k, ids in included[w, mode].items()}
                    for mode in MODES_PLUS} for w in ('all', *WINDOWS)}
    return {'format': 'h3-core-lane-coverage-v1', 'scope': 'exposed_h2_development_only',
            'inputs': PINS_MID | {ARCHIVE.as_posix(): ARCHIVE_SHA, POSITIONS.as_posix(): POSITIONS_SHA,
                                  DUOS.as_posix(): DUOS_SHA}, 'lookbackDays': 90, 'sameSeriesExcluded': True,
            'keyOrder': 'position 1 on safe lane, opposing position 3 on off lane; native sides may swap',
            'historyMaps': len(history), 'historyDiagnostics': dict(diagnostics), 'coverage': coverage, 'maps': rows}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['capture', 'write', 'verify'])
    mode = parser.parse_args().mode
    if mode == 'capture':
        capture()
    else:
        report = build()
        if mode == 'write':
            with REPORT.open('x', encoding='utf8', newline='\n') as f:
                head = {k: v for k, v in report.items() if k != 'maps'}
                f.write(json.dumps(head, indent=2)[:-2] + ',\n  "maps": [\n')
                f.write(',\n'.join('    ' + json.dumps(row) for row in report['maps']) + '\n  ]\n}\n')
        else:
            require(json.loads(REPORT.read_bytes()) == report, 'Frozen core lane coverage differs')
        print(json.dumps(report['coverage']['all']['retrospective']))
