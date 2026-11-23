"""Historical mid lane economy at second 600, oriented to team A of each exposed H2 draft."""
import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path

from audit_h3_mid_matchups import (MODES_PLUS, REPORT as MATCHUPS, archived_attempts,
                                  history_input, raw_receipt, write_new)
from audit_h3_role_practice import WINDOW_US, micros
from audit_h3_training_profiles import count_coverage, index
from audit_wallachia_client_stats import read_pinned, require
from review_h3_expected_positions import WINDOWS, load_inputs

MATCHUP_SHA = 'f660db9fad9ea7f36a991a2093d0b9c8a9806548384f71f60fc50e4bebe0397b'
DATASET = '.tools/s304-hero-dataset-r1/dataset.json'
DATASET_SHA = '51d07fc0531a07f004a41598f195efd31b1222a25b663f1a8f78af74f8a8856a'
ARCHIVE = Path('.tools/h3-mid-economy-receipts-r1.json')
ARCHIVE_SHA = '8268110d04bf47e234e9982a8e1724a2a670424518a50feee1e6f35d54268bd8'
REPORT = Path('docs/evidence/s3-04-h3-mid-economy.json')


def value_at_600(player, field):
    times, values = player.get('times'), player.get(field)
    if not isinstance(times, list) or not isinstance(values, list) or len(times) != len(values):
        return None
    indexes = [i for i, t in enumerate(times) if type(t) is int and t == 600]
    if len(indexes) != 1:
        return None
    value = values[indexes[0]]
    return value if type(value) is int and value >= 0 else None


def projection(raw):
    if raw is None:
        return None
    mids = sorted((p for p in raw['players'] if p.get('lane_role') == 2), key=lambda p: p['player_slot'])
    require(len(mids) == 2 and mids[0]['player_slot'] < 5 and mids[1]['player_slot'] >= 128,
            'Previously established mid lanes differ')
    require(type(raw['duration']) is int and raw['duration'] > 0, 'Invalid map duration')
    return [{'slot': p['player_slot'], 'heroId': p['hero_id'],
             **{k: value_at_600(p, k) if raw['duration'] >= 600 else None for k in ('gold_t', 'xp_t')}}
            for p in mids]


def prior_ids(rows):
    return {pid for r in rows for mode in MODES_PLUS for pid in r[mode]['priorMidMaps']}


def capture(rows):
    history, attempts = history_input(), archived_attempts()
    entries = {}
    for mid in sorted(prior_ids(rows), key=int):
        h = history[mid]
        entries[mid] = {'sha': h['receiptSha256'], 'mids': projection(raw_receipt(mid, h, attempts))}
    write_new(ARCHIVE, {'format': 'h3-mid-economy-receipts-v1', 'matchupsSha256': MATCHUP_SHA, 'maps': entries})


def summarize(heroes_ab, sources):
    gold, xp = [], []
    both = reversed_count = 0
    for mids in sources:
        if mids is None:
            continue
        ids = [p['heroId'] for p in mids]
        require(heroes_ab == ids or heroes_ab == ids[::-1], 'Historical mid matchup differs')
        a, b = mids if heroes_ab == ids else mids[::-1]
        reversed_count += a['slot'] >= 128
        paired = 0
        for k, deltas in [('gold_t', gold), ('xp_t', xp)]:
            if a[k] is not None and b[k] is not None:
                deltas.append(a[k] - b[k])
                paired += 1
        both += paired == 2
    return {'heroesAB': heroes_ab, 'priorMaps': len(sources), 'heroAOnDireInReadReceipts': reversed_count,
            'goldN': len(gold), 'xpN': len(xp), 'bothN': both,
            'meanGoldDeltaAB': round(sum(gold) / len(gold), 6) if gold else None,
            'meanXpDeltaAB': round(sum(xp) / len(xp), 6) if xp else None}


def build(rows):
    maps, meta, targets, groups = load_inputs()
    history = history_input()
    dataset = index([r for r in read_pinned(DATASET, DATASET_SHA)['rows'] if r['pairedEligible']])
    require(dataset.keys() == maps.keys() == index(rows).keys(), 'Different H2 targets')
    archive = read_pinned(ARCHIVE, ARCHIVE_SHA)
    sources = archive['maps']
    require(archive['format'] == 'h3-mid-economy-receipts-v1' and archive['matchupsSha256'] == MATCHUP_SHA
            and sources.keys() == prior_ids(rows), 'Different history')
    for mid, entry in sources.items():
        h = history[mid]
        require(entry['sha'] == h['receiptSha256'], 'Historical receipt changed')
        for p in entry['mids'] or []:
            require(any(m['slot'] == p['slot'] and m['heroId'] == p['heroId'] for m in h['players']),
                    'Historical mid hero changed')
    results, included = [], defaultdict(lambda: defaultdict(set))
    for r in rows:
        mid, window = r['matchId'], r['window']
        d = dataset[mid]
        side = d['teamASide']
        require(side in ('radiant', 'dire') and d['nominalWindow'] == window == targets[mid]['window']
                and d['startedAt'] == maps[mid]['startedAt'] and d['seriesKey'] == targets[mid]['seriesKey'],
                'Different target orientation, clock or partition')
        cutoff = micros(d['startedAt'])
        row = {'matchId': mid, 'window': window, 'teamASide': side}
        for mode in MODES_PLUS:
            prior = r[mode]['priorMidMaps']
            require(len(set(prior)) == len(prior), 'Duplicate historical map')
            for pid in prior:
                h = history[pid]
                require(pid != mid and h['seriesId'] and h['seriesId'] != meta[mid]['sourceSeriesId']
                        and cutoff - WINDOW_US <= int(h['startedAtUs']) < int(h['completedAtUs']) < cutoff
                        and (mode == 'retrospective' or int(h['fetchedAtUs']) < cutoff), 'History outside cutoff')
            pair = r[mode]['expectedMidHeroesRadiantDire']
            s = summarize(pair[::-1] if pair and side == 'dire' else pair, [sources[i]['mids'] for i in prior])
            row[mode] = s
            flags = {'targets': True, 'hasPriors': bool(prior), 'hasGold': s['goldN'] > 0,
                     'hasXp': s['xpN'] > 0, 'hasBoth': s['bothN'] > 0, 'atLeastThreeBoth': s['bothN'] >= 3}
            for w in (window, 'all'):
                for key, present in flags.items():
                    ids = included[w, mode][key]
                    if present:
                        ids.add(mid)
        results.append(row)
    coverage = {w: {mode: {k: count_coverage(ids, groups) for k, ids in included[w, mode].items()}
                    for mode in MODES_PLUS} for w in ('all', *WINDOWS)}
    return {'format': 'h3-mid-economy-v1', 'scope': 'exposed_h2_development_only', 'matchupsSha256': MATCHUP_SHA,
            'datasetSha256': DATASET_SHA, 'economyArchiveSha256': ARCHIVE_SHA, 'second': 600,
            'uniqueHistoryMaps': len(sources), 'missingRawReceiptIds': [i for i in sources if sources[i]['mids'] is None],
            'coverage': coverage, 'maps': results}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['capture', 'write', 'verify'])
    mode = parser.parse_args().mode
    rows = read_pinned(MATCHUPS, MATCHUP_SHA)['maps']
    if mode == 'capture':
        capture(rows)
        print(hashlib.sha256(ARCHIVE.read_bytes()).hexdigest())
    else:
        report = build(rows)
        if mode == 'write':
            with REPORT.open('x', encoding='utf8', newline='\n') as out:
                out.write(json.dumps({k: v for k, v in report.items() if k != 'maps'}, indent=2)[:-2] + ',\n  "maps": [\n')
                out.write(',\n'.join('    ' + json.dumps(r) for r in report['maps']) + '\n  ]\n}\n')
        else:
            require(json.loads(REPORT.read_bytes()) == report, 'Different frozen mid economy')
        print(json.dumps(report['coverage']['all']['retrospective']))
