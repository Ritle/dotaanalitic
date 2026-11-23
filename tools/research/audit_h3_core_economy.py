"""Ten-minute economy of prior pro lane matchups, always carry minus opposing offlaner."""
import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path

from audit_h3_core_lanes import REPORT as MATCHUPS, core_lanes
from audit_h3_mid_economy import value_at_600
from audit_h3_mid_matchups import MODES_PLUS, archived_attempts, history_input, raw_receipt, write_new
from audit_h3_role_practice import WINDOW_US, micros
from audit_h3_side_lanes import LANES
from audit_h3_training_profiles import count_coverage, index
from audit_wallachia_client_stats import read_pinned, require
from review_h3_expected_positions import SLOTS, WINDOWS, load_inputs

MATCHUP_SHA = 'ce656af36e41786716fd6d9722629ca4030db1daa14e902753b2148ad42eed10'
ARCHIVE = Path('.tools/h3-core-economy-receipts-r1.json')
ARCHIVE_SHA = 'd303d595db308a8d6a66d6c05ff8413834d643178b62d976de157a3255a59455'
REPORT = Path('docs/evidence/s3-04-h3-core-economy.json')


def projection(raw):
    if raw is None:
        return None
    members = sorted(raw['players'], key=lambda p: p['player_slot'])
    heroes = [p['hero_id'] for p in members]
    require([p['player_slot'] for p in members] == SLOTS and len(set(heroes)) == 10, 'Unbound draft')
    require(type(raw['duration']) is int and raw['duration'] > 0, 'Invalid map duration')
    pairs = core_lanes(heroes, [p.get('position_est') for p in members], [p.get('lane_role') for p in members])
    lanes = {}
    for name, (pair, _) in zip(LANES, pairs, strict=True):
        if pair:
            players = [members[heroes.index(hero)] for hero in pair]
            lanes[name] = [{'slot': p['player_slot'], 'heroId': p['hero_id'],
                            **{k: value_at_600(p, k) if raw['duration'] >= 600 else None for k in ('gold_t', 'xp_t')}}
                           for p in players]
    return lanes


def referenced_maps(rows):
    return {pid for row in rows for mode in MODES_PLUS for lane in LANES for pid in row[mode][lane]['priorMatchIds']}


def capture(rows):
    history, attempts = history_input(), archived_attempts()
    sources = {}
    for mid in sorted(referenced_maps(rows), key=int):
        h = history[mid]
        sources[mid] = {'sha': h['receiptSha256'], 'lanes': projection(raw_receipt(mid, h, attempts))}
    write_new(ARCHIVE, {'format': 'h3-core-economy-receipts-v1', 'matchupsSha256': MATCHUP_SHA, 'maps': sources})


def summarize(pair, target_lane, prior_ids, sources):
    require(len(set(prior_ids)) == len(prior_ids), 'Duplicate historical map on one lane')
    values = {'gold_t': [], 'xp_t': []}
    both = swapped = missing = 0
    for pid in prior_ids:
        lanes = sources[pid]['lanes']
        if lanes is None:
            missing += 1
            continue
        found = [(name, players) for name, players in lanes.items() if [p['heroId'] for p in players] == pair]
        require(len(found) == 1, 'Directed carry/offlaner matchup differs from frozen source')
        name, (carry, off) = found[0]
        swapped += name != target_lane
        complete = True
        for field, deltas in values.items():
            if carry[field] is None or off[field] is None:
                complete = False
            else:
                deltas.append(carry[field] - off[field])
        both += complete
    gold, xp = values['gold_t'], values['xp_t']
    return {'carryOffHeroes': pair, 'priorN': len(prior_ids), 'missingReceipts': missing,
            'swappedNativeSides': swapped, 'goldN': len(gold), 'xpN': len(xp), 'bothN': both,
            'meanGoldCarryMinusOff': round(sum(gold) / len(gold), 6) if gold else None,
            'meanXpCarryMinusOff': round(sum(xp) / len(xp), 6) if xp else None}


def build(rows):
    maps, meta, targets, groups = load_inputs()
    require(index(rows).keys() == maps.keys(), 'Different H2 cohort')
    history = history_input()
    archive = read_pinned(ARCHIVE, ARCHIVE_SHA)
    sources = archive['maps']
    require(archive['format'] == 'h3-core-economy-receipts-v1' and archive['matchupsSha256'] == MATCHUP_SHA and
            sources.keys() == referenced_maps(rows), 'Different archive')
    for pid, entry in sources.items():
        h = history[pid]
        require(entry['sha'] == h['receiptSha256'], 'Different receipt')
        bound = {p['slot']: p['heroId'] for p in h['players']}
        for name, (c, o) in (entry['lanes'] or {}).items():
            require(name in LANES and bound[c['slot']] == c['heroId'] and bound[o['slot']] == o['heroId']
                    and (c['slot'] < 128) == (name == LANES[0]) and (o['slot'] < 128) != (name == LANES[0]),
                    'Different native core slots')
    output, included = [], defaultdict(lambda: defaultdict(set))
    for r in rows:
        mid, window = r['matchId'], r['window']
        require(targets[mid]['window'] == window, 'Wrong partition')
        cutoff = micros(maps[mid]['startedAt'])
        row = {'matchId': mid, 'window': window}
        for mode in MODES_PLUS:
            lanes = {}
            for name in LANES:
                e = r[mode][name]
                for pid in e['priorMatchIds']:
                    h = history[pid]
                    require(pid != mid and h['seriesId'] and h['seriesId'] != meta[mid]['sourceSeriesId'] and
                            cutoff - WINDOW_US <= int(h['startedAtUs']) < int(h['completedAtUs']) < cutoff and
                            (mode == 'retrospective' or int(h['fetchedAtUs']) < cutoff), 'Historical cutoff differs')
                lanes[name] = summarize(e['expectedCarryOff'], name, e['priorMatchIds'], sources)
            row[mode] = lanes
            joint = [s['bothN'] for s in lanes.values()]
            flags = {'targets': True, 'anyLaneWithBoth': max(joint) > 0, 'bothLanesWithBoth': min(joint) > 0,
                     'bothLanesThreeOrMore': min(joint) >= 3,
                     'bothLanesWithGold': all(s['goldN'] for s in lanes.values()),
                     'bothLanesWithXp': all(s['xpN'] for s in lanes.values())}
            for w in (window, 'all'):
                for k, passed in flags.items():
                    ids = included[w, mode][k]
                    if passed:
                        ids.add(mid)
        output.append(row)
    coverage = {w: {mode: {k: count_coverage(ids, groups) for k, ids in included[w, mode].items()}
                    for mode in MODES_PLUS} for w in ('all', *WINDOWS)}
    return {'format': 'h3-core-economy-v1', 'scope': 'exposed_h2_development_only', 'matchupsSha256': MATCHUP_SHA,
            'economyArchiveSha256': ARCHIVE_SHA, 'second': 600, 'orientation': 'carry minus opposing offlaner',
            'uniqueHistoryMaps': len(sources), 'missingRawReceiptIds': [i for i,v in sources.items() if v['lanes'] is None],
            'coverage': coverage, 'maps': output}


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
                head = {k: v for k, v in report.items() if k != 'maps'}
                out.write(json.dumps(head, indent=2)[:-2] + ',\n  "maps": [\n')
                out.write(',\n'.join('    ' + json.dumps(r) for r in report['maps']) + '\n  ]\n}\n')
        else:
            require(report == json.loads(REPORT.read_bytes()), 'Frozen core economy differs')
        print(json.dumps(report['coverage']['all']['retrospective']))
