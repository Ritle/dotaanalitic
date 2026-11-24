"""Restore receipt-bound kills and measure diagnostic and timely hero coverage on frozen H2 drafts."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path

from audit_h3_mid_matchups import archived_attempts, raw_receipt
from audit_h3_training_profiles import count_coverage, index
from audit_wallachia_client_stats import read_pinned, require
from export_h3_pair_history import IMPORT, META, PINS
from review_h3_ewc_kills import CAPTURE, HISTORY, SLOTS, by_slot

TARGETS = ('docs/evidence/s3-04-h3-pair-coverage.json', 'fb8251946eab6d38a7853f85829b82afd8207f87fba9b4488e8edc4d3be84a6d')
ARCHIVE = Path('.tools/h3-kill-receipt-projections-r2.json')
REVISION = Path('.tools/s3-04-h3-kill-history-r2.json')
REPORT = Path('docs/evidence/s3-04-h3-kill-history-coverage.json')
DAY_US = 86_400_000_000


def encode(obj):
    return json.dumps(obj, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def output(path, data):
    if path.exists():
        require(path.read_bytes() == data, f'Existing result differs: {path}')
    else:
        with path.open('xb') as f:
            f.write(data)


def projected_receipt(mid, frozen, item):
    require(item['projectionSha256'] == item['replay']['payloadSha256'] == frozen['receiptSha256']
            and item['replay']['originalPayloadSha256'] == item['source']['payloadSha256'],
            'Import receipt chain differs')
    for folder in ['s304-history-details-r1', 's304-history-continuation-r1', 's304-history-quota-resume-r1']:
        path = Path('.tools', folder, f'map-{mid}.json')
        if not path.exists():
            continue
        receipt = json.loads(path.read_bytes()).get('receipt')
        if not receipt or receipt['projectionSha256'] != frozen['receiptSha256']:
            continue
        raw = receipt['projection']
        require(digest(encode(raw)) == frozen['receiptSha256'] and receipt['source'] == item['source']
                and receipt['source']['provider'] == 'opendota' and receipt['source']['endpoint'] == '/matches/' + mid,
                'Invalid projected OpenDota response')
        return raw
    return None


def project(frozen, raw, identities, verified):
    if raw is None:
        return {'status': 'missing_receipt', 'slots': {}}
    require(str(raw['match_id']) == frozen['matchId'] and frozen['isPro'] is True
            and raw['start_time'] * 1000000 == int(frozen['startedAtUs'])
            and type(raw['duration']) is int and raw['duration'] > 0
            and (raw['start_time'] + raw['duration']) * 1000000 == int(frozen['completedAtUs']),
            'Map identity or clock differs')
    if frozen['seriesId'] and raw.get('series_id') and str(raw['series_id']) != frozen['seriesId']:
        return {'status': 'series_conflict', 'slots': {}}
    picks = by_slot(frozen['players'], 'slot')
    players = by_slot(raw['players'], 'player_slot')
    accounts = Counter(p.get('account_id') for p in players.values())
    local_ids = Counter(local_id for local_id, _ in identities.values())
    slots = {}
    for slot in sorted(SLOTS):
        p = players[slot]
        require(p['hero_id'] == picks[slot]['heroId'], 'Historical hero/slot mismatch')
        account = p.get('account_id')
        local_id, expected = identities[slot]
        kills = p.get('kills')
        if (type(account) is not int or account <= 0 or str(account) != expected or
                accounts[account] != 1 or local_ids[local_id] != 1 or (local_id, expected) not in verified):
            slots[str(slot)] = 'unverified_identity'
        elif kills is None:
            slots[str(slot)] = 'missing_counter'
        elif type(kills) is not int or not 0 <= kills <= 32767:
            slots[str(slot)] = 'invalid_counter'
        else:
            slots[str(slot)] = kills
    return {'status': 'matched', 'slots': slots}


def capture(parent, target_report):
    snapshot = read_pinned(*CAPTURE)
    identities = {(r['playerId'], r['externalAccountId']) for r in snapshot['source']['identities']
                  if r['provider'] == 'opendota' and r['status'] == 'verified'}
    require(len({account for _, account in identities}) == len(identities), 'Conflicting verified accounts')
    drafts = index(snapshot['heroes'])
    imported = index(read_pinned(IMPORT, PINS[IMPORT])['plan']['maps'])
    attempts = archived_attempts()
    records = {}
    for m in parent['maps']:
        mid = m['matchId']
        if mid in drafts:
            draft = drafts[mid]
            require(draft['sourceSha256'] == m['receiptSha256'], 'Wrong frozen draft')
            raw = raw_receipt(mid, m, attempts)
            local = by_slot(draft['players'], 'player_slot')
            accounts = by_slot(draft['receiptPlayers'], 'player_slot')
            require(all(local[p['slot']]['hero_id'] == accounts[p['slot']]['hero_id'] == p['heroId']
                        for p in m['players']), 'Identity snapshot hero disagrees with draft')
            bindings = {s: (local[s]['player_id'], str(accounts[s]['account_id'])) for s in SLOTS}
            kind = 'raw_response'
        else:
            item = imported[mid]
            raw = projected_receipt(mid, m, item)
            bindings = {s: (p['playerId'], p['accountId']) for s, p in by_slot(item['members'], 'slot').items()}
            kind = 'import_projection'
        records[mid] = dict(kind=kind, receiptSha256=m['receiptSha256'], **project(m, raw, bindings, identities))
    groups = defaultdict(list)
    for m in read_pinned(META, target_report['inputs'][META]):
        if m['seriesProvider'] == 'opendota' and m['sourceSeriesId']:
            groups[m['sourceSeriesId']].append(m['matchId'])
    return dict(format='h3-kill-receipt-projections-v1', parentSha256=HISTORY[1], identitySha256=CAPTURE[1],
                importSha256=PINS[IMPORT], metadataSha256=target_report['inputs'][META], groups=groups, records=records)


def revise(parent, archive):
    maps = index(parent['maps'])
    require(archive['parentSha256'] == HISTORY[1] and maps.keys() == archive['records'].keys(), 'Different cohort')
    reasons, sources, completeness = Counter(), Counter(), Counter()
    missing = []
    for mid, m in maps.items():
        entry = archive['records'][mid]
        require(entry['receiptSha256'] == m['receiptSha256'] and m['isPro'] is True, 'Different map binding')
        status, slots = entry['status'], entry['slots']
        require(status in ('matched', 'missing_receipt', 'series_conflict'), 'Unexpected map status')
        require(set(slots) == ({str(s) for s in SLOTS} if status == 'matched' else set()), 'Incomplete slot inventory')
        if status == 'matched':
            sources[entry['kind']] += 1
        else:
            missing.append(dict(matchId=mid, reason=status))
        filled = 0
        for p in m['players']:
            require(p['kills'] is None, 'Expected the original empty kill history')
            v = slots.get(str(p['slot']), status)
            if type(v) is int:
                require(0 <= v <= 32767, 'Invalid retained kill count')
                p['kills'] = v
                reasons['known_zero' if v == 0 else 'known_positive'] += 1
                filled += 1
            else:
                require(v in ('missing_receipt', 'series_conflict', 'unverified_identity', 'missing_counter',
                              'invalid_counter'), 'Unexpected slot status')
                reasons[v] += 1
        completeness['allTen' if filled == 10 else 'partial' if filled else 'none'] += 1
    return dict(maps=len(maps), sources=sources, slots=reasons, mapsWithCounters=completeness, unavailable=missing)


def prior_coverage(rows, cutoff, series):
    retrospective = timely = False
    for start, end, fetched, known, previous in rows:
        if previous and previous != series and cutoff - 90 * DAY_US <= start < end < cutoff:
            retrospective = True
            if known is not None and known < cutoff and fetched < cutoff:
                timely = True
                break
    return retrospective, timely


def coverage(history, targets, groups):
    maps = index(history['maps'])
    by_hero = defaultdict(list)
    for m in maps.values():
        times = tuple(int(m[k]) for k in ('startedAtUs', 'completedAtUs', 'fetchedAtUs'))
        known = None if m['knownAtUs'] is None else int(m['knownAtUs'])
        for p in m['players']:
            if p['kills'] is not None:
                by_hero[p['heroId']].append((*times, known, m['seriesId']))
    groups = {key: set(ids) for key, ids in groups.items()}
    sets = defaultdict(set)
    for t in targets['rows']:
        mid, window = t['matchId'], t['window']
        m = maps[mid]
        require(m['seriesId'] and json.loads(t['seriesKey']) == ['opendota', m['seriesId']]
                and mid in groups[m['seriesId']], 'Invalid target series')
        counts = [[0, 0], [0, 0]]
        for p in m['players']:
            availability = prior_coverage(by_hero[p['heroId']], int(m['startedAtUs']), m['seriesId'])
            for mode, present in enumerate(availability):
                counts[mode][p['slot'] >= 128] += present
        sets[window, 'targets'].add(mid)
        for key, (r, d) in zip(('retrospective', 'knownBeforeStart'), counts):
            if r and d:
                sets[window, key + 'BothSides'].add(mid)
            if r == d == 5:
                sets[window, key + 'AllTen'].add(mid)
    result = {}
    for w, original in targets['partitions'].items():
        result[w] = {k: count_coverage(sets[w, k], groups) for k in ('targets', 'retrospectiveBothSides',
                     'retrospectiveAllTen', 'knownBeforeStartBothSides', 'knownBeforeStartAllTen')}
        require(result[w]['targets'] == original['targets'], 'Window denominator changed')
    return result


def run(mode):
    parent = read_pinned(*HISTORY)
    targets = read_pinned(*TARGETS)
    require(parent['syntheticOnly'] is False and targets['scope'] == 'exposed_development_only'
            and targets['inputs'][HISTORY[0]] == HISTORY[1], 'Unexpected history or scope')
    if mode == 'capture':
        output(ARCHIVE, encode(capture(parent, targets)) + b'\n')
        return
    expected = json.loads(REPORT.read_bytes()) if mode == 'verify' else None
    source_sha = expected['receiptProjectionSha256'] if expected else digest(ARCHIVE.read_bytes())
    archive = read_pinned(ARCHIVE, source_sha)
    require(archive['format'] == 'h3-kill-receipt-projections-v1' and archive['identitySha256'] == CAPTURE[1]
            and archive['importSha256'] == PINS[IMPORT] and archive['metadataSha256'] == targets['inputs'][META],
            'Unexpected receipt projection inputs')
    counts = revise(parent, archive)
    parent['sourceSha256'] = source_sha
    revision = encode(parent) + b'\n'
    report = dict(format='h3-kill-history-coverage-v1', scope=targets['scope'], parentSha256=HISTORY[1],
                  targetReportSha256=TARGETS[1], receiptProjectionSha256=source_sha, revisionSha256=digest(revision),
                  counts=counts, windows=coverage(parent, targets, archive['groups']), lookbackDays=90,
                  patchPolicy='all_patches_descriptive', trainingPerformed=False, deployable=False)
    if expected:
        require(expected == report and REVISION.read_bytes() == revision, 'History revision or coverage differs')
    else:
        output(REVISION, revision)
        output(REPORT, (json.dumps(report, indent=2) + '\n').encode())
    print(json.dumps({k: v for k, v in counts.items() if k != 'unavailable'}))
    for w, row in report['windows'].items():
        print(w, [v['maps'] for v in row.values()])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['capture', 'write', 'verify'])
    run(parser.parse_args().mode)
