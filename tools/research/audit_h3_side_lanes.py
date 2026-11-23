"""Coverage of ordered safe-duo versus off-duo matchups in exposed H2 drafts."""
import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path

from audit_h3_mid_matchups import ARCHIVE, ARCHIVE_SHA, MODES_PLUS, PINS_MID, history_input
from audit_h3_role_practice import WINDOW_US, micros
from audit_h3_training_profiles import count_coverage
from audit_wallachia_client_stats import read_pinned, require
from review_h3_expected_positions import LEDGER, MODES, PINS, SLOTS, WINDOWS, load_inputs

REPORT = Path('docs/evidence/s3-04-h3-side-lane-coverage.json')
LANES = ('radiantSafeVsDireOff', 'direSafeVsRadiantOff')


def expected_duo(side, positions):
    groups = [[hero for hero, suggestion in side if suggestion == pos] for pos in positions]
    if any(len(g) > 1 for g in groups):
        return None, 'duplicateRole'
    if any(not g for g in groups):
        return None, 'missingRole'
    return tuple(sorted(g[0] for g in groups)), 'expected'


def expected_matchups(heroes, roles):
    require(len(heroes) == len(roles) == 10, 'Invalid draft length')
    slots = list(zip(heroes, roles, strict=True))
    result = []
    for safe, off in ((slots[:5], slots[5:]), (slots[5:], slots[:5])):
        a, safe_status = expected_duo(safe, (1, 5))
        b, off_status = expected_duo(off, (3, 4))
        result.append(((a, b) if a and b else None, [safe_status, off_status]))
    return result


def observed_matchups(heroes, codes):
    require(len(heroes) == 10, 'Expected ten heroes')
    if len(codes) != 10 or any(type(c) is not int or c not in (1, 2, 3, 4) for c in codes):
        return [(None, 'missingCodes')] * 2
    slots = list(zip(heroes, codes, strict=True))
    result = []
    for safe, off in ((slots[:5], slots[5:]), (slots[5:], slots[:5])):
        a = tuple(sorted(hero for hero, lane in safe if lane == 1))
        b = tuple(sorted(hero for hero, lane in off if lane == 3))
        if len(a) == len(b) == 2:
            result.append(((a, b), 'observed2v2'))
        else:
            result.append((None, 'non2v2'))
    return result


def history_sources(maps, history, extra):
    by_duel = defaultdict(list)
    by_map = {}
    counts = Counter()
    for mid, h in history.items():
        if not h['seriesId']:
            counts['unknownSeriesMaps'] += 1
            continue
        heroes = [p['heroId'] for p in h['players']]
        require([p['slot'] for p in h['players']] == SLOTS and len(set(heroes)) == 10 and
                all(type(v) is int and v > 0 for v in heroes), 'Invalid professional draft')
        start, end, fetched = (int(h[k]) for k in ('startedAtUs', 'completedAtUs', 'fetchedAtUs'))
        require(start < end <= fetched, 'Invalid receipt clocks')
        codes = []
        if mid in maps:
            m = maps[mid]
            require(m['sha'] == h['receiptSha256'] and micros(m['startedAt']) == start and
                    micros(m['fetchedAt']) == fetched and [p['heroId'] for p in m['members']] == heroes,
                    'Different role/hero receipt')
            codes = [p['laneRole'] for p in m['members']]
        elif mid in extra:
            require(extra[mid]['sha'] == h['receiptSha256'], 'Different supplementary receipt')
            codes = extra[mid]['lanes']
        by_map[mid] = observed_matchups(heroes, codes)
        for duel, status in by_map[mid]:
            counts[status + 'Lanes'] += 1
            if duel:
                by_duel[duel].append((mid, h['seriesId'], start, end, fetched))
    return by_duel, by_map, counts


def prior_maps(records, mid, series, cutoff, timely):
    return sorted((pid for pid, grp, start, end, fetched in records if pid != mid and grp != series
                   and cutoff - WINDOW_US <= start and end < cutoff and (not timely or fetched < cutoff)), key=int)


def build():
    maps, metadata, targets, groups = load_inputs()
    history = history_input()
    ledger = read_pinned(LEDGER, PINS_MID[LEDGER.as_posix()])
    extra = read_pinned(ARCHIVE, ARCHIVE_SHA)
    require(ledger['inputs'] == PINS and ledger['predictions'].keys() == maps.keys() and
            extra['inputs'] == PINS_MID and extra['maps'].keys() <= history.keys() - maps.keys(), 'Different inputs')
    by_duel, by_map, history_counts = history_sources(maps, history, extra['maps'])
    coverage = defaultdict(lambda: defaultdict(set))
    lane_counts = defaultdict(Counter)
    rows = []
    for mid in sorted(maps, key=int):
        m = maps[mid]
        window, series = targets[mid]['window'], metadata[mid]['sourceSeriesId']
        require(series == history[mid]['seriesId'], 'Target series differs')
        heroes = [p['heroId'] for p in m['members']]
        cutoff = micros(m['startedAt'])
        row = {'matchId': mid, 'window': window}
        for mode in MODES_PLUS:
            role_mode = mode if mode in MODES else 'retrospective'
            roles = [p['role'] for p in ledger['predictions'][mid][role_mode]]
            lanes = {}
            expected = covered = 0
            counters = Counter()
            for name, (duel, statuses), (observed, layout) in zip(
                    LANES, expected_matchups(heroes, roles), by_map[mid], strict=True):
                priors = prior_maps(by_duel.get(duel, ()), mid, series, cutoff, mode != 'retrospective')
                expected += duel is not None
                covered += bool(priors)
                agreement = duel == observed if duel and observed else None
                counters[layout] += 1
                counters['missingRole'] += 'missingRole' in statuses
                counters['duplicateRole'] += 'duplicateRole' in statuses
                counters['comparable'] += agreement is not None
                counters['agree'] += agreement is True
                lanes[name] = {'expectedSafeOffDuos': [list(d) for d in duel] if duel else None,
                               'safeOffStatus': statuses, 'priorMatchIds': priors,
                               'targetLayoutAudit': layout, 'targetAgreementAudit': agreement}
            row[mode] = lanes
            for group in ('all', window):
                sets = coverage[group, mode]
                for metric, present in [('targets', True), ('anyExpected', expected > 0), ('bothExpected', expected == 2),
                                        ('anyWithHistory', covered > 0), ('bothWithHistory', covered == 2)]:
                    ids = sets[metric]
                    if present:
                        ids.add(mid)
                lane_counts[group, mode].update(counters)
        rows.append(row)
    summary = {w: {mode: {'mapsAndSeries': {k: count_coverage(ids, groups) for k, ids in coverage[w, mode].items()},
                          'targetLaneDiagnostics': dict(lane_counts[w, mode])} for mode in MODES_PLUS}
               for w in ('all', *WINDOWS)}
    return {'format': 'h3-side-lane-coverage-v1', 'scope': 'exposed_h2_development_only', 'inputs': PINS_MID,
            'additionalLaneArchiveSha256': ARCHIVE_SHA, 'lookbackDays': 90, 'sameSeriesExcluded': True,
            'keyOrder': 'unordered safe duo then unordered enemy off duo; Radiant/Dire may swap',
            'historyMaps': len(history), 'historyDiagnostics': dict(history_counts), 'coverage': summary, 'maps': rows}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    mode = parser.parse_args().mode
    report = build()
    if mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            head = {k: v for k, v in report.items() if k != 'maps'}
            out.write(json.dumps(head, indent=2)[:-2] + ',\n  "maps": [\n')
            out.write(',\n'.join('    ' + json.dumps(r) for r in report['maps']) + '\n  ]\n}\n')
    else:
        require(json.loads(REPORT.read_bytes()) == report, 'Different frozen side lane audit')
    print(json.dumps(report['coverage']['all']))
