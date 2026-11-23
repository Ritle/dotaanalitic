"""Export receipt-bound, exposed professional drafts for the existing H3 builder."""
import argparse
import hashlib
import json
from pathlib import Path
from datetime import datetime, timezone

from audit_wallachia_client_stats import require, read_pinned
from audit_h3_training_profiles import CAPTURE, INVENTORY, META, PRIOR, index

SOURCE = '.tools/s304-history-coverage-source-r1.json'
IMPORT = '.tools/s304-history-import-plan.json'
EXPORT = '.tools/s3-04-h3-pair-history.json'
PINS = {PRIOR: '3e99815196c5af863180ec0a76cb29295793716ae63fcbdd8aedc5e4aae0a6a5',
        IMPORT: '7f03db0d51ffd63f404ee304b43dba8575341ce950942676cda9eb038da3616f'}
SLOTS = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]


def micros(stamp):
    delta = datetime.fromisoformat(stamp.replace('Z', '+00:00')) - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return (delta.days * 86400 + delta.seconds) * 1000000 + delta.microseconds


def players(rows, slot, hero):
    pairs = sorted((r[slot], r[hero]) for r in rows)
    require([s for s, _ in pairs] == SLOTS and all(type(h) is int and h > 0 for _, h in pairs)
            and len({h for _, h in pairs}) == 10, 'Invalid historical draft')
    return [{'heroId': h, 'slot': s, 'kills': None} for s, h in pairs]


def build():
    receipt = read_pinned(PRIOR, PINS[PRIOR])
    inputs = PINS | {p: receipt['inputs'][p] for p in (INVENTORY, CAPTURE, META, SOURCE)}
    source = read_pinned(SOURCE, inputs[SOURCE])['source']
    require(source['syntheticOnly'] is False and source['request']['purpose'] == 'development_only',
            'Expected real development snapshot')
    captures = index(read_pinned(CAPTURE, inputs[CAPTURE])['heroes'])
    inventory = index(read_pinned(INVENTORY, inputs[INVENTORY])['maps'])
    extra = index(read_pinned(IMPORT, inputs[IMPORT])['plan']['maps'])
    meta = index(read_pinned(META, inputs[META]))
    candidates = index(source['candidates'])
    require(captures.keys() == inventory.keys() and meta.keys() == candidates.keys()
            and meta.keys() - captures.keys() <= extra.keys(), 'Incomplete history sources')
    snapshot = micros(source['request']['snapshotAt'])
    maps, excluded = [], []
    for mid, c in candidates.items():
        o, m = c['outcome'], meta[mid]
        if c['isPro'] is not True or c['ingestState'] != 'accepted' or o['status'] != 'verified':
            excluded.append(mid)
            continue
        evidence = o['sourceEvidence']
        require(o['matchId'] == mid and o['seriesId'] == m['seriesId'] == c['seriesId'] and
                o['dataRevision'] == m['dataRevision'] == c['dataRevision'] and
                o['teamAId'] == c['radiantTeamId'] and o['teamBId'] == c['direTeamId'] and
                type(c['radiantWin']) is bool and c['radiantWin'] is o['teamAWon'] and
                evidence['receiptId'] == o['outcomeReceiptId'], 'Outcome or side mismatch')
        if mid in captures:
            d, inv = captures[mid], inventory[mid]
            require(d['sourceSha256'] == inv['sourceSha256'] == evidence['payloadSha256'] and
                    d['receiptId'] == evidence['receiptId'] and d['dataRevision'] == inv['dataRevision'] == c['dataRevision']
                    and inv['sourceHeroesAgree'] and inv['finalHeroes'], 'Draft receipt mismatch')
            picks = players(d['players'], 'player_slot', 'hero_id')
            require(picks == players(d['receiptPlayers'], 'player_slot', 'hero_id'), 'Receipt heroes differ')
            fetched, patch = inv['sourceFetchedAt'], inv['canonicalPatchId']
        else:
            d = extra[mid]
            require(d['projectionSha256'] == d['replay']['payloadSha256'] == evidence['payloadSha256']
                    and d['source']['payloadSha256'] == d['replay']['originalPayloadSha256']
                    and d['sourceSeriesId'] == m['sourceSeriesId'] and not d['reasons'], 'Import projection mismatch')
            picks = players(d['members'], 'slot', 'heroId')
            fetched, patch = d['source']['fetchedAt'], d['patchId']
        start, end = micros(o['startedAt']), micros(o['completedAt'])
        observed = max(micros(fetched), micros(evidence['receiptFetchedAt']))
        require(micros(m['startedAt']) == start == int(c['startedAtUs']) and
                micros(m['completedAt']) == end == int(c['endedAtUs']) and
                start < end <= observed <= snapshot and end <= micros(o['labelVerifiedAt']) <= snapshot,
                'Map or observation clocks differ')
        require(all(f['knownAtUs'] is None for f in c['facts']) and patch is None,
                'New proof requires review of its availability and patch binding')
        require(m['seriesProvider'] in (None, 'opendota') and bool(m['sourceSeriesId']) == c['seriesSourceMatched'],
                'Unverified series namespace')
        maps.append({'matchId': mid, 'seriesId': m['sourceSeriesId'], 'canonicalPatchId': patch,
                     'isPro': True, 'radiantWin': c['radiantWin'], 'startedAtUs': str(start),
                     'completedAtUs': str(end), 'knownAtUs': None, 'fetchedAtUs': str(observed),
                     'receiptSha256': evidence['payloadSha256'], 'players': picks})
    maps.sort(key=lambda r: (int(r['startedAtUs']), int(r['matchId'])))
    fingerprint = hashlib.sha256(json.dumps(inputs, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    return ({'format': 'verified-draft-hero-context-history-v1', 'sourceSha256': fingerprint,
             'syntheticOnly': False, 'snapshotAtUs': str(snapshot), 'maps': maps}, excluded)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    verify = parser.parse_args().mode == 'verify'
    history, excluded = build()
    if verify:
        require(history == json.loads(Path(EXPORT).read_bytes()), 'Different frozen export')
    else:
        with Path(EXPORT).open('x', encoding='utf8', newline='\n') as out:
            json.dump(history, out, separators=(',', ':'))
            out.write('\n')
    print(json.dumps({'maps': len(history['maps']), 'excludedWithoutVerifiedOutcome': excluded,
                      'sha256': hashlib.sha256(Path(EXPORT).read_bytes()).hexdigest()}))
