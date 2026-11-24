"""Coverage of first outer tower loss in earlier pro games of the ten picked heroes."""
import argparse
import hashlib
import json
from collections import Counter, defaultdict
from pathlib import Path

from audit_h3_mid_matchups import HISTORY, PINS_MID, archived_attempts, history_input, raw_receipt, write_new
from audit_h3_role_practice import WINDOW_US, micros
from audit_h3_training_profiles import count_coverage, index
from audit_wallachia_client_stats import read_pinned, require
from freeze_h3_core_economy import PLAN as COHORT
from review_h3_expected_positions import META, PINS, WINDOWS

ARCHIVE = Path('.tools/h3-first-tower-sources-r1.json')
REPORT = Path('docs/evidence/s3-04-h3-first-tower-coverage.json')
COHORT_SHA = '417ff234a321217087e87ac00b58125321f9fb7df6a33ee04838e7d057c58178'
ARCHIVE_SHA = '7befc35d94b6a9cb99fac93b69b24045ac70fe5a107d856b635aaa4d5a907952'
SIDES = ('radiant', 'dire')
BUILDINGS = {f'npc_dota_{owner}_tower1_{lane}': (side, bit)
             for side, owner in zip(SIDES, ('goodguys', 'badguys'), strict=True)
             for lane, bit in [('top', 1), ('mid', 8), ('bot', 64)]}


def project(raw):
    if raw is None:
        return None
    log = raw.get('objectives')
    events = None
    if isinstance(log, list):
        events = []
        for event in log:
            if not isinstance(event, dict) or not isinstance(event.get('type'), str):
                events.append([None, None])
                continue
            if event['type'] == 'building_kill':
                key = event.get('key')
                if not isinstance(key, str) or not key or 'tower1' in key:
                    events.append([key, event.get('time')])
    return {'duration': raw.get('duration'), 'final': [raw.get('tower_status_' + s) for s in SIDES], 'events': events}


def classify(source):
    if source is None:
        return 'missing_receipt', None, None
    if source['events'] is None:
        return 'missing_log', None, None
    masks = source['final']
    if any(type(m) is not int or not 0 <= m <= 65535 for m in masks):
        return 'missing_end_state', None, None
    seconds = {}
    for key, t in source['events']:
        if not isinstance(key, str) or key not in BUILDINGS:
            return 'unknown_building', None, None
        if type(t) is not int or type(source['duration']) is not int or not 0 <= t <= source['duration']:
            return 'invalid_time', None, None
        if key in seconds:
            return 'duplicate_tower', None, None
        seconds[key] = t
    final = dict(zip(SIDES, masks, strict=True))
    destroyed = {key for key, (side, bit) in BUILDINGS.items() if not final[side] & bit}
    if destroyed != seconds.keys():
        return 'end_state_mismatch', None, None
    if not seconds:
        return 'no_loss', None, None
    first = min(seconds.values())
    sides = {BUILDINGS[k][0] for k, t in seconds.items() if t == first}
    if len(sides) > 1:
        return 'simultaneous_sides', first, None
    return 'known', first, sides.pop()


def capture(history):
    attempts = archived_attempts()
    sources = {}
    for mid, h in history.items():
        raw = raw_receipt(mid, h, attempts)
        if raw is not None:
            require(raw['start_time'] * 1000000 == int(h['startedAtUs']) and
                    (raw['start_time'] + raw['duration']) * 1000000 == int(h['completedAtUs']), 'Receipt clock differs')
        sources[mid] = {'sha': h['receiptSha256'], 'source': project(raw)}
    return {'format': 'h3-first-tower-sources-v1', 'historySha256': PINS_MID[HISTORY], 'maps': sources}


def prior_counts(rows, cutoff, series):
    n = own = timely_n = timely_own = 0
    for start, end, fetched, previous, lost_first in rows:
        if previous and previous != series and cutoff - WINDOW_US <= start < end < cutoff:
            n += 1
            own += lost_first
            if fetched < cutoff:
                timely_n += 1
                timely_own += lost_first
    return n, own, timely_n, timely_own


def build(history):
    sources = read_pinned(ARCHIVE, ARCHIVE_SHA)
    require(sources['historySha256'] == PINS_MID[HISTORY] and sources['maps'].keys() == history.keys(),
            'Tower sources differ from the frozen pro maps')
    by_hero, statuses = defaultdict(list), Counter()
    for mid, h in history.items():
        entry = sources['maps'][mid]
        require(entry['sha'] == h['receiptSha256'], 'Tower record from another receipt')
        state, _, lost = classify(entry['source'])
        statuses[state] += 1
        if state == 'known' and h['seriesId']:
            start, end, fetched = (int(h[k]) for k in ('startedAtUs', 'completedAtUs', 'fetchedAtUs'))
            require(start < end <= fetched, 'Invalid historical clock')
            for p in h['players']:
                side = SIDES[int(p['slot'] >= 128)]
                by_hero[p['heroId']].append((start, end, fetched, h['seriesId'], side == lost))
    meta = index(read_pinned(META, PINS[META]))
    groups = defaultdict(set)
    for mid, m in meta.items():
        if m['seriesProvider'] and m['sourceSeriesId']:
            groups[m['seriesProvider'], m['sourceSeriesId']].add(mid)
    plan = read_pinned(COHORT, COHORT_SHA)
    targets = index(plan['maps'])
    buckets, output = defaultdict(set), []
    for mid, m in targets.items():
        h, window, series = history[mid], m['window'], meta[mid]['sourceSeriesId']
        cutoff = micros(m['startedAt'])
        require(meta[mid]['seriesProvider'] == 'opendota' and series and h['seriesId'] == series
                and json.loads(m['seriesKey']) == ['opendota', series]
                and cutoff == int(h['startedAtUs']) and m['teamASide'] in SIDES, 'Target binding differs')
        ordered = sorted(h['players'], key=lambda p: p['slot'])
        require([p['slot'] for p in ordered] == [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
                and len({p['heroId'] for p in ordered}) == 10, 'Invalid draft')
        if m['teamASide'] == 'dire':
            ordered = ordered[5:] + ordered[:5]
        slots = [[p['heroId'], *prior_counts(by_hero[p['heroId']], cutoff, series)] for p in ordered]
        for mode, col in [('retrospective', 1), ('receiptBeforeStart', 3)]:
            counts = [s[col] for s in slots]
            flags = {'targets': True, 'bothFivesRepresented': bool(max(counts[:5]) and max(counts[5:])),
                     'allTen': min(counts) > 0, 'allTenAtLeastThree': min(counts) >= 3}
            for period in ('all', window):
                for flag, passed in flags.items():
                    if passed:
                        buckets[period, mode, flag].add(mid)
        output.append({'matchId': mid, 'window': window, 'slotsAB': slots})
    coverage = {w: {mode: {flag: count_coverage(buckets[w, mode, flag], groups)
                           for flag in ('targets', 'bothFivesRepresented', 'allTen', 'allTenAtLeastThree')}
                    for mode in ('retrospective', 'receiptBeforeStart')} for w in ('all', *WINDOWS)}
    return {'format': 'h3-first-tower-coverage-v1', 'scope': 'exposed_h2_development_only', 'trainingPerformed': False,
            'deployable': False, 'inputs': {HISTORY: PINS_MID[HISTORY], META: PINS[META], COHORT.as_posix(): COHORT_SHA,
                                            ARCHIVE.as_posix(): ARCHIVE_SHA},
            'historyMapStatus': dict(statuses), 'lookbackDays': 90, 'seriesRule': 'known other series only',
            'side': 'owner of first destroyed outer tower, historical native sides',
            'slotsAB': ['heroId', 'knownPriorMaps', 'ownSideLostFirst', 'timelyPriorMaps', 'timelyOwnSideLostFirst'],
            'coverage': coverage, 'maps': output}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['capture', 'verify-sources', 'write', 'verify'])
    mode = parser.parse_args().mode
    history = history_input()
    if mode == 'capture':
        write_new(ARCHIVE, capture(history))
        print(hashlib.sha256(ARCHIVE.read_bytes()).hexdigest())
    elif mode == 'verify-sources':
        require(capture(history) == read_pinned(ARCHIVE, ARCHIVE_SHA), 'Source replay differs')
    else:
        report = build(history)
        if mode == 'write':
            with REPORT.open('x', encoding='utf8', newline='\n') as dest:
                header = {k: v for k, v in report.items() if k != 'maps'}
                dest.write(json.dumps(header, indent=2)[:-2] + ',\n  "maps": [\n')
                dest.write(',\n'.join('    ' + json.dumps(r) for r in report['maps']) + '\n  ]\n}\n')
        else:
            require(report == json.loads(REPORT.read_bytes()), 'Coverage differs')
        print(json.dumps(report['historyMapStatus']))
