"""Reconstruct two whole Wallachia BO3s without publishing accounts, labels or scores."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from audit_h3_expansion import PINS, index, load_sources, observations
from build_h3_development_tables import DAY_US, micros, profile_values, project_history, validate_history
from collect_h3_replay_batch import canonical, digest, require
from h3_discovery_admission import materialize as vectors
from h3_discovery_context import validate_clock
from prepare_h3_late_inputs import bundle_bridge
from review_h3_birmingham_1078322 import add_observations
from review_h3_dreamleague29_validation import draft_sides
from review_h3_ewc_clocks import coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned
from review_h3_pari_recovery import materialize as previous
from run_h3_discovery import map_details

EVIDENCE = Path('docs/evidence')
NAME = 's3-04-h3-wallachia-development-delta.json'
DELTA = 'e2626f2fe4ac29c10b41b66a2b527c0379a1fe2d0f5e498ac98de5ff1ad293d8'
BASE = 'e08f0075b457765fe935e87e5f308997f8e222710eda9e75b13c02c0bbe1f058'
BRACKET = 'f403a4d820dc5cf54489743091cbca61e5da0c3db3f943dca3a61179189a677a'
SELECTED = '2026-12-17T03:03:31Z'
GUARD = dict(eligible=['1143900','1143923','1143982','1144223','1144336','1144466','1144467','1144525','1144540','1144646','1144740','1144979','1145377','1145411'], revisions=42,
             claimsInstalled=False, inventorySha256='c13aa793c8159aac7c1e1374615a39ffcb2905079547aaf7c425d87b9e4427aa')
GROUPS = {'1145377': ['9010847796', '9010913001', '9010993339'], '1145411': ['9011023151', '9011114952']}
EXTRA = '9007784381'
BUILD = '6934'
FILES = {
    '9007784381.json': '243efe318ca505303d875d9ee332071da778b34951a6028ad47adf0462ce36ac',
    '9010847796.json': 'ae3b3f2b83d1c19ac1d32f00406056ac7913ffbfa7a6efc467503f5155cc7cbb',
    '9010913001.json': '909a8711783021920e33dbf603b86ae3bb310cb11edadad0975910062dc8982d',
    '9010993339.json': '9e162d3d90a904bd06f3d1ab20adeedf5b944a9c42165ed559f80dd8776c62ba',
    '9011023151.json': '6b0aff24977b1b421da8b5a84906549ebde301264b3bd4336bc44664d8a3d2d5',
    '9011114952.json': 'fc743e5edfda3d143c7ee9684028ec18d78114b42141a9d851d6237bb6ce13a7',
    'opendota-9010993339.json': '23b8c0561e9cd39749c835da55dc778802ce2cdfe2542056c09228d0546b6dc5',
    'opendota-9011023151.json': '915e8f829631633fa74ee8ab7f3c13067317e03734f03bcc3fa480a861a14972',
    'stratz-9007784381.json': 'e003f010a19c5e88ffa5ec3e9b69d8fa34afc5fc4913037dc76e51aa74c9eee3',
    'h3-expansion-source-pins.json': '1304b07791b2e03849df633cd5a5cc7e62fc54d48c51132d6126ca827f82483d',
    's3-04-h3-first-batches.json': '0e3e4c1acb1a232efe0aebea6db433abfb94ddff72f7bfdac2e1d88991c94a60',
    's3-04-h3-second-batches.json': '983ce97da3b80a76b44e97fc6371a1e65fb9d70bdd0a95aa90ead444ecff9d62',
    's3-04-h3-wallachia-three-series.json': 'dd4e6a4d31e0c2691465dd32a35531abfae41ed4aed181c9c1da3e0520ae6f21',
    's3-04-h3-wallachia-1145366-late-extension.json': '05aa369c6d13047be624798ee2057155d3ad900edc7befdd3e51a1a86dfd337b',
}


def bracket_rows(bracket, history):
    ids = {m['seriesId'] for m in history} | set(GROUPS)
    require(sorted(ids) == GUARD['eligible'], 'Series outside archive review')
    rows = {}
    for info in bracket['series_infos']:
        sid = str(info['series_id'])
        if sid not in ids:
            continue
        members = list(map(str, info['match_ids']))
        proof = source_membership(bracket, members, sid, check_score=True)
        require(sid not in rows and proof['status'] == 'complete_map_list' and proof['bestOf'] == 3
                and info['series_type'] == 1 and members == GROUPS.get(sid, members)
                and len(set(members)) == len(members), 'Incomplete or ambiguous bracket')
        rows[sid] = dict(series=sid, league='20279', maps=members, seriesType=1, start=info['start_time'],
                         teams=sorted([info['team_id_1'], info['team_id_2']]))
    require(set(rows) == ids and all(m['matchId'] in rows[m['seriesId']]['maps'] for m in history),
            'Missing bracket member')
    return rows


def read_map(base, cache, mid, row, end, archive):
    if mid in archive:
        path = base / '.tools/v1-retest-collection-20261106/cache' / f'map-{mid}.json'
        raw = json.loads(path.read_bytes())['rawBody'].encode()
        checksum = archive[mid]['receiptSha256']
    else:
        path = cache / f'opendota-{mid}.json'
        raw, checksum = path.read_bytes(), FILES[path.name]
    require(sha256(raw).hexdigest() == checksum, 'Different OpenDota receipt')
    game = json.loads(raw)
    match, url = map_details(game, row, mid, dict(end=end), micros(SELECTED) // 10**6)
    match['receiptSha256'] = checksum
    if mid in archive:
        require(all(archive[mid][k] == v for k, v in match.items()), 'Archive map drift')
    replay = read_pinned(cache / f'{mid}.json', FILES[mid + '.json'])
    header = captured_header(mid, match, replay)
    require(replay['url'] == url and header['serverBuild'] == BUILD and micros(header['fetchedAt']) <= micros(SELECTED)
            and game['game_mode'] == 2, 'Replay or mode mismatch')
    players = sorted(game['players'], key=lambda p: p['player_slot'])
    ids = [p['account_id'] for p in players]
    require(len(set(ids)) == 10 and all(type(i) is int and 0 < i < 4294967295 for i in ids), 'Unknown player')
    return match, dict(matchId=mid, startedAtUs=match['startedAtUs'], receipt=checksum,
                       teams=[str(game[k + '_team_id']) for k in ('radiant', 'dire')],
                       players=[[str(p['account_id']), p['hero_id']] for p in players])


def prepare(base, cache):
    read_pinned(PINS, FILES[PINS.name])
    sources = load_sources()
    archive = index(sources['history']['maps'])
    builds, clocks = observations(sources)
    prior = None
    for name in FILES:
        if name.startswith('s3-04-'):
            report = read_pinned(EVIDENCE / name, FILES[name])
            add_observations(report, builds, clocks)
            if name == 's3-04-h3-wallachia-1145366-late-extension.json':
                prior = report
    require(prior is not None, 'Missing donor list')
    history = [archive[mid] for mid in prior['rows'][-1]['historyIds'] + [EXTRA]]
    bracket = read_pinned(base / '.tools/h2-membership-valve-20261123/20279.json', BRACKET)
    rows = bracket_rows(bracket, history)
    matches, groups = {}, {}
    for sid, ids in {**GROUPS, archive[EXTRA]['seriesId']: [EXTRA]}.items():
        group = []
        for mid in ids:
            match, projection = read_map(base, cache, mid, rows[sid], bracket['info']['end_timestamp'], archive)
            require(not group or int(matches[group[-1]['matchId']]['completedAtUs']) < int(match['startedAtUs']),
                    'Overlapping maps in series')
            matches[mid] = match
            group.append(projection)
        if sid in GROUPS:
            groups[sid] = group
    clock_file = f'stratz-{EXTRA}.json'
    clock = validate_clock(read_pinned(cache / clock_file, FILES[clock_file]), archive[EXTRA], '20279')
    require(clock['gameVersionId'] == 190 and builds.setdefault(EXTRA, BUILD) == BUILD, 'History version drift')
    require(EXTRA not in clocks or all(clock[k] == v for k, v in clocks[EXTRA].items()), 'Clock conflict')
    clocks[EXTRA] = clock
    result = subprocess.run(['node', 'tools/research/recover-h3-wallachia-h2.mjs', str(base)],
                            input=canonical(dict(groups=groups, selectedAt=SELECTED)), stdout=subprocess.PIPE,
                            timeout=180, check=True)
    return sources, matches, history, builds, clocks, json.loads(result.stdout)


def client_profiles(directory, cards, values, ids):
    # The old table selected only heroes used there. Bind each file to the actual build directory.
    blobs = {r['blob']: r for r in values}
    profiles = {}
    for hero in ids:
        card = cards[str(hero)]
        path = 'dota/scripts/npc/heroes/' + card['name'] + '.txt'
        entry, = [e for e in directory if e['path'] == path and e['type'] == 'file']
        row = blobs.get(entry['sha'])
        require(row and row['heroId'] == card['id'] == hero and row['name'] == card['name'],
                'Missing or mismatched client blob')
        profiles[hero] = row
    return profiles


def build_delta(base, cache):
    old = previous(EVIDENCE)
    require(digest(old) == BASE, 'Wrong parent')
    sources, matches, history, builds, clocks, recovered = prepare(base, cache)
    require(recovered['featureOrder'] == old['featureOrder']['H2'], 'H2 schema changed')
    wall = sources['wallachia-full-client']
    revision, = [r for r in wall['revisions'] if r['name'] == 'Client ' + BUILD]
    ref = sources['refs'][0]
    published = ref['commit']['committer']['date']
    cards = sources['cat-' + ref['sha']]
    path = '.tools/h3-wallachia-client-6934-sources.json'
    client = read_pinned(base / path, wall['inputs'][path])
    require(client['revision'] == revision['revision'], 'Wrong client revision')
    ids = {p['heroId'] for mid, m in matches.items() if mid != EXTRA for p in m['players']}
    heroes = client_profiles(json.loads(client['directoryJson']), cards, wall['heroValues'], ids)
    common, additions = [], {}
    projected = {m['matchId']: project_history(m) for m in history}
    proof = {m['matchId']: dict(seriesId=m['seriesId'], openDota=m['receiptSha256'],
                                completedAtUs=m['completedAtUs'], **clocks[m['matchId']]) for m in history}
    for sid, ids in GROUPS.items():
        key = json.dumps(['opendota', sid], separators=(',', ':'))
        first = matches[ids[0]]
        cutoff = first['startedAtUs']
        validate_history(history, first, key, BUILD, builds, clocks, {})
        require(max(micros(published), micros(revision['commitAt'])) < int(cutoff)
                and len(projected) == 15 and (projected.keys() & matches.keys()) == {EXTRA}
                and min(int(m['startedAtUs']) for m in history) >= int(matches[ids[-1]]['startedAtUs']) - 90 * DAY_US,
                'Invalid profile or history window')
        targets = {}
        for mid in ids:
            match, row = matches[mid], recovered['rows'][mid]
            stamp = datetime.fromtimestamp(int(match['startedAtUs']) // 10**6, timezone.utc)
            sides = draft_sides(match, row['teamASide'])
            values = profile_values({BUILD: heroes}, BUILD, sides, cards)
            measured = coverage(history, match)
            require(row['cutoffAtUs'] == cutoff and values is not None and measured['covered'], 'Missing coverage')
            common.append(dict(matchId=mid, seriesKey=key, window='development_test',
                               startedAt=stamp.isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
                               teamASide=row['teamASide'], featureHistoryCutoffAtUs=cutoff, serverBuild=BUILD,
                               catalogueRevision=ref['sha'], teamA=sides[0], teamB=sides[1],
                               historyIds=measured['historyIds'], h2=row['h2'], profiles=values))
            targets[mid] = dict(openDota=match['receiptSha256'], replay=FILES[mid + '.json'], **row)
        additions[sid] = dict(targets=targets, donors=proof)
    with TemporaryDirectory() as tmp:
        kernel = Path(tmp) / 'h3-kernel.mjs'
        kernel.write_bytes(bundle_bridge())
        rows = vectors(kernel, old['featureOrder'], common, projected, node='node')
    return dict(format='h3-wallachia-development-delta-v1', scope=old['scope'], window='development_test',
                baseSha256=BASE, combinedRowsSha256=digest(ordered(old, rows)), selectedAt=SELECTED, guard=GUARD,
                sources=dict(bracket=BRACKET, files=FILES, client=revision['revision'], clientAt=revision['commitAt'],
                             clientDirectory=wall['inputs'][path], heroBlobs={str(k): v['blob'] for k, v in heroes.items()},
                             catalogueAt=published, **recovered['sources']),
                controlMaps=recovered['controls'], lineupRevision=recovered['revision'], historyAsOf=recovered['historyAsOf'],
                h2Policy='wallachia_only_frozen_R2_before_series_excluding_all_five_targets',
                featureOrder=old['featureOrder'], previousCommon=old['common'], common=dict(maps=57, wholeSeries=25),
                rows=rows, additions=additions, strictEligibleMaps=0, trainingPerformed=False,
                independentTestPerformed=False, deployable=False)


def ordered(old, rows):
    return sorted(old['rows'] + rows, key=lambda r: (r['startedAt'], r['matchId']))


def combine(old, extra):
    require(digest(old) == BASE == extra['baseSha256'] and old['featureOrder'] == extra['featureOrder']
            and old['common'] == extra['previousCommon'] and set(extra['additions']) == set(GROUPS)
            and not any(extra[k] for k in ('strictEligibleMaps', 'trainingPerformed', 'independentTestPerformed',
                                            'deployable')), 'Invalid scope or base')
    rows = ordered(old, extra['rows'])
    require(len(rows) == len({r['matchId'] for r in rows}) == extra['common']['maps'] == 57
            and len({r['seriesKey'] for r in rows}) == extra['common']['wholeSeries'] == 25
            and digest(rows) == extra['combinedRowsSha256'], 'Duplicate, changed or partial rows')
    for sid, ids in GROUPS.items():
        key = json.dumps(['opendota', sid], separators=(',', ':'))
        group = [r for r in rows if r['seriesKey'] == key]
        proof = extra['additions'][sid]
        require([r['matchId'] for r in group] == ids and set(proof['targets']) == set(ids), 'Incomplete series')
        cutoff = micros(group[0]['startedAt'])
        for r in group:
            t = proof['targets'][r['matchId']]
            require(r['window'] == 'development_test' and r['serverBuild'] == BUILD and r['teamASide'] == t['teamASide']
                    and r['featureHistoryCutoffAtUs'] == t['cutoffAtUs'] == str(cutoff) and len(r['inputs']) == 14
                    and r['inputs'][:2] == t['h2'] and len(r['historyIds']) == len(proof['donors']) == 15
                    and set(r['historyIds']) == set(proof['donors']), 'Target binding differs')
        for d in proof['donors'].values():
            require(d['seriesId'] not in GROUPS and int(d['completedAtUs']) < cutoff
                    and processed_before(d, cutoff), 'Late or sibling donor')
    return dict(extra, format='h3-wallachia-supplemented-development-v1', rows=rows, deltaSha256=digest(extra),
                additions={**old['additions'], **extra['additions']},
                parentMetadata={k: v for k, v in old.items() if k not in ('rows', 'additions')})


def materialize(evidence):
    extra = json.loads((evidence / NAME).read_bytes())
    require(digest(extra) == DELTA, 'Unrecognized Wallachia snapshot')
    return combine(previous(evidence), extra)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--offline-output', type=Path)
    mode.add_argument('--rebuild-delta', type=Path)
    args = parser.parse_args()
    if args.rebuild_delta:
        result = build_delta(Path('../dotaanalitic'), Path('.tools/h3-pari-cross'))
        combine(previous(EVIDENCE), result)
        require(digest(result) == DELTA, 'Rebuild differs from the accepted revision')
    else:
        result = materialize(EVIDENCE)
    with (args.rebuild_delta or args.offline_output).open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(**result['common'], sha256=digest(result))))
