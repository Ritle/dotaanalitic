"""Replay the private EWC transfer and extend only the retrospective H3 input table."""

import argparse
import base64
from datetime import datetime
import json
from math import isclose, isfinite
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

from audit_h3_expansion import PINS, digest, exact_profiles, index, load_sources, observations
from build_h3_development_tables import BRIDGE, EVIDENCE, SLOTS, micros
from plan_h3_calibration_recovery import BRACKETS, REPORTS, TABLE, add_observations, calibration_rows
from review_h3_dreamleague_6791 import verify_client
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_replay_header import header
from run_h3_discovery import read_config


PRIOR = (EVIDENCE / 's3-04-h3-ewc-1121275-calibration-extension.json',
         '33f3878163f7eaee8f63725334276a23699445bc48277f147593c3dd1a12900a')
ARCHIVE = '4558c03f0489180b9c10d37a502b4ee5efe530d583ff21b5a61462396e588571'
MANIFEST = '9a8b69b75e9d37c70966f64bd5b359f1ddcc83b8a7a254de07af1aa81ad2ad2b'
PAIRED = 'h3-pc2-tier1-ewc-paired-inputs-r1.json'
SCREEN = 'h3-pc2-tier1-ewc-additional-r1.json'
DL30 = 's304-dl30-crosscheck-after-restore-r1.json'
PC2_COMMIT = '89958f22ea0ffe3a5b09baa8d537e65c123d2426'
LEAGUE, BUILD = '19785', '6852'
SERIES = {'1118317', '1118425', '1118570', '1118573', '1118603', '1118657'}


def unpack(archive, work):
    # Check the whole transfer, materialize only EWC. Never apply the unrelated overlays.
    require(digest(archive.read_bytes()) == ARCHIVE, 'Wrong transfer archive')
    with zipfile.ZipFile(archive) as packet:
        raw = packet.read('manifest.json')
        require(digest(raw) == MANIFEST, 'Wrong transfer manifest')
        files = json.loads(raw)['files']
        require(len(packet.namelist()) == len(set(packet.namelist())) == len(files) + 1 == 64
                and set(packet.namelist()) == {r['path'] for r in files} | {'manifest.json'}, 'Transfer inventory')
        for row in files:
            name = row['path']
            data = packet.read(name)
            require(len(data) == row['bytes'] and digest(data) == row['sha256'], 'Transfer hash: ' + name)
            if name.startswith('ewc/'):
                path = (work / name).resolve()
                require(path.is_relative_to(work / 'ewc'), 'Invalid EWC path')
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
    root = work / 'ewc'
    bundle = json.loads((root / PAIRED).read_bytes())
    for item in bundle['files']:
        data = base64.b64decode(item['bytesBase64'], validate=True)
        require(data == (root / item['name']).read_bytes() and digest(data) == item['sha256'], 'Paired file drift')
    return root


def replay(root, inputs):
    # Only the two scripts pinned in the reviewed archive are executed, offline, using the local build.
    work = root.parent
    for path in (root / 'checks').iterdir():
        shutil.copyfile(path, root / path.name)
    (work / '.tools').mkdir()
    shutil.copyfile(inputs / DL30, work / '.tools' / DL30)
    checks = work / 'checks.json'
    subprocess.run([sys.executable, '-I', '-B', str(root / 'check-protection.py'), str(work), '.', str(root),
                    str(checks)], check=True, capture_output=True, timeout=60)
    verified = json.loads(checks.read_bytes())
    require(verified == json.loads((root / 'protection-recheck-r1.json').read_bytes())
            and len(verified['checks']) == 11 and verified['noHitsInCheckedSnapshots'] is True, 'Exclusion check')
    return replay_paired(root), verified


def replay_paired(root):
    work = root.parent
    expected = (root / 'paired-inputs-final.json').read_bytes()
    # The current context module widened a TS parameter type. Use the original kernel for byte parity.
    original = work / 'original'
    for entry in json.loads(expected)['code']:
        name = entry['path']
        data = (subprocess.check_output(['git', 'show', PC2_COMMIT + ':' + name])
                if name.endswith('.mts') else Path(name).read_bytes())
        require(digest(data) == entry['sha256'], 'PC2 kernel differs: ' + name)
        (original / name).parent.mkdir(exist_ok=True, parents=True)
        (original / name).write_bytes(data)
    zod = Path('packages/contracts/node_modules/zod')
    shutil.copytree(zod, original / zod)
    out = work / 'replay.json'
    subprocess.run(['node', '--experimental-strip-types', str(root / 'assemble-paired.mjs'), '.', str(original),
                    str(root), str(out)], check=True, capture_output=True, timeout=120)
    require(out.read_bytes() == expected, 'Paired H2/H3 replay differs')
    return json.loads(expected)


def check_history(rows, targets, series):
    ids = set()
    for row in rows:
        key = row['seriesKey']
        provider, sid = json.loads(key) if key.startswith('[') else key.split(':')
        require(provider == 'opendota' and isinstance(sid, str) and sid.isdecimal() and sid not in series
                and row['matchId'] not in targets and row['matchId'] not in ids and row['isPro'] is True,
                'Duplicate, non-pro or target series in H2 history')
        ids.add(row['matchId'])


def check_sides(target, native, teams, paired):
    players = target['members']
    native = sorted(native, key=lambda p: p['player_slot'])
    ids = target['providerTeamIds']
    require(len(set(ids)) == 2 and teams[ids[0]] != teams[ids[1]]
            and [p['slot'] for p in players] == [p['player_slot'] for p in native] == SLOTS
            and len({p['accountId'] for p in players}) == len({p['heroId'] for p in players}) == 10
            and all(p['accountId'].isdecimal() and 0 < int(p['accountId']) < 4294967295 for p in players)
            and all(r['series_id'] == target['seriesId'] and r['series_type'] == 3 and r['leagueid'] == 19785
                    and r['match_id'] == target['matchId'] and [r['radiant_team_id'], r['dire_team_id']] == ids
                    and r['hero_id'] == p['heroId'] for p, r in zip(players, native, strict=True)), 'Native slots differ')
    side = 'radiant' if teams[ids[0]] < teams[ids[1]] else 'dire'
    require(paired['teamASide'] == side, 'Team A orientation differs')
    return dict(teamAProviderId=ids[0 if side == 'radiant' else 1], teamASide=side)


def compare_inputs(row, paired, order):
    values = dict(paired['h3'])
    values['moveSpeedDeltaPer10'] = values.pop('meanMoveSpeedDelta') / 10
    values['attackRangeDeltaPer100'] = values.pop('meanAttackRangeDelta') / 100
    require(row['matchId'] == paired['matchId'] and row['teamASide'] == paired['teamASide']
            and row['catalogueRevision'] == paired['catalogueRevision']
            and row['historyCoverage'] == paired['contextCoverage'] and row['historyIds'] == paired['contextDonorIds']
            and len(row['inputs']) == len(order) == len(values) == 14 and set(order) == values.keys()
            and all(isfinite(x) and isclose(x, values[k], abs_tol=1e-12, rel_tol=0)
                    for k, x in zip(order, row['inputs'], strict=True)), 'PC1 feature parity differs')


def replay_proofs(root, screen):
    records = [t for series in screen['featureReadyCandidates'] for t in series['targetMaps']]
    records.extend(x['replay'] for x in screen['newHistoryReceipts'].values())
    records.extend(screen['otherBuildDeferred']['targetMaps'])
    proofs = {}
    for entry in records:
        mid = entry['mapId']
        decoded = header((root / 'replay-headers' / (mid + '.dem-header')).read_bytes())
        require(decoded['headerSha256'] == entry['headerSha256'] and decoded['directoryVersion'] == entry['build']
                and entry['openDotaPacketSha256'] == screen['inputs'][f'od-{mid}.json']
                and entry['build'] == ('6854' if entry['seriesId'] == '1118725' else BUILD), 'Replay proof differs')
        proofs[mid] = entry['build']
    require(len(proofs) == 18, 'Incomplete build inventory')
    return proofs


def verify_donors(root, screen, sources, donors, builds):
    history = index(sources['history']['maps'])
    known, clocks = observations(sources)
    for pin in REPORTS:
        add_observations(read_pinned(*pin), known, clocks)
    previous = read_pinned(EVIDENCE / 's3-04-h3-ewc-1118443-calibration-extension.json',
                           '9c96d96fe399633cb4efb37ce9a208800b4ff6f1b7e38d50fc6627740ca90a66')
    for mid, clock in previous['historicalClocks'].items():
        known[mid] = previous['replayProofs'][mid]['serverBuild']
        clocks[mid] = clock
    require(len(donors) == 9 and screen['newHistoryReceipts'].keys() <= donors.keys(), 'History inventory')
    for mid, row in donors.items():
        require(row['matchId'] == mid and row['isPro'] is True and row['seriesId'] not in SERIES, 'Invalid donor')
        if mid in history:
            require(all(row[k] == v for k, v in history[mid].items() if k not in ('receiptSha256', 'fetchedAtUs')),
                    'Archived history differs')
        if mid in screen['newHistoryReceipts']:
            added = screen['newHistoryReceipts'][mid]
            name = f'stratz-{mid}.json'
            receipt = read_pinned(root / 'earlier-provider-receipts' / name, screen['inputs'][name])
            clocks[mid] = clock_row(row, receipt, earlier=True)
            require(receipt == added['clockReceipt'] and clocks[mid] == added['clock']
                    and row['receiptSha256'] == added['replay']['openDotaPacketSha256']
                    and builds[mid] == BUILD, 'History receipt differs')
        else:
            require(mid in history and known[mid] == BUILD and mid in clocks, 'Missing older proof')
            builds[mid] = known[mid]
    return {mid: clocks[mid] for mid in sorted(donors)}


def verify_scope(work, bracket, sources, capture, root):
    info = bracket['info']
    config = work / 'scope.json'
    config.write_text(json.dumps(dict(format='h3-replay-discovery-v1', leagues={
        LEAGUE: dict(start=info['start_timestamp'], end=info['end_timestamp'])})))
    read_config(config)
    calendar = json.loads((root / 'checks/pc2-h2-tier-calendar-scope-20261211.json').read_bytes())
    edition, = [e for e in calendar['editions'] if str(e.get('leagueId')) == LEAGUE]
    ids = {t['matchId'] for t in capture['targets']}
    require(edition['priorBo3Status'] == 'development_excluded' and edition['beforeH2Window'] is True
            and str(info['league_id']) == LEAGUE and len(ids) == len(capture['targets']) == 12
            and ids.isdisjoint(sources['h2']['targetLedger']['mapIds'])
            and ids.isdisjoint(index(sources['history']['maps'])) and ids.isdisjoint(index(sources['meta']))
            and SERIES.isdisjoint(str(r['sourceSeriesId']) for r in sources['meta'] if r['seriesProvider'] == 'opendota'),
            'Wrong edition or overlap with frozen corpus')
    check_history(capture['history']['maps'], ids, SERIES)
    return ids


def build(inputs, provider_root):
    prior, frozen = read_pinned(*PRIOR), read_pinned(*TABLE)
    name, sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / name, sha)
    sources = load_sources()
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        root = unpack(inputs / 'handoff.zip', work)
        capture, ctx, screen, timeline = [json.loads((root / file).read_bytes()) for file in (
            'h2-private-local-capture-r1.json', 'h3-context-projection-r1.json', SCREEN,
            'checks/ewc-native-timeline-and-final-picks.json')]
        ids = verify_scope(work, bracket, sources, capture, root)
        paired, verified = replay(root, inputs)
        builds = replay_proofs(root, screen)
        donors = ctx['donors']
        clocks = verify_donors(root, screen, sources, donors, builds)
        heroes = base64.b64decode(sources['ewcSource']['files'][BUILD]['scripts/npc/npc_heroes.txt'], validate=True)
        client = verify_client((root / 'client/steam-6852.inf').read_bytes(),
                               (root / 'client/pak01_dir-6852.txt').read_bytes(), heroes, build=BUILD)
        require(client == screen['baselineHeroResource'], 'Hero profile differs')
        pins = {k: digest((root / k).read_bytes()) for k in (PAIRED, SCREEN, 'paired-inputs-final.json',
                'protection-recheck-r1.json', 'h2-private-local-capture-r1.json', 'h3-context-projection-r1.json')}

    names = {r['name']: r['id'] for key, cat in sources.items() if key.startswith('cat-') for r in cat.values()}
    profiles = exact_profiles(sources, names)
    processing = {mid: {k: clock[k] for k in ('parsedDateTime', 'statsDateTime')} for mid, clock in clocks.items()}
    window, = [w for w in sources['floors']['windows'] if w['name'] == 'calibration']
    targets, vectors = index(capture['targets']), index(paired['rows'])
    teams = {t['providerTeamId']: int(t['teamId']) for t in capture['teams']}
    orders = prior['featureOrder']
    old = prior['rows']
    require(orders == frozen['featureOrder'] and len(old) == len(index(old)) == 16 and not prior['strictEligibleMaps']
            and len({r['seriesKey'] for r in old}) == 8 and ids == vectors.keys()
            and ids.isdisjoint(index(old)) and ids.isdisjoint(index(frozen['rows']))
            and paired['targetOutcomeIncluded'] is False, 'Frozen table differs')
    rows, proofs = [], {}
    for series in screen['featureReadyCandidates']:
        sid = series['seriesId']
        key = json.dumps(['opendota', sid], separators=(',', ':'))
        mids = [t['mapId'] for t in series['targetMaps']]
        proof = source_membership(bracket, mids, sid, check_score=True)
        require(sid in SERIES and sid not in proofs and proof['status'] == 'complete_map_list'
                and proof['sourceMapIds'] == mids and proof['bestOf'] == len(mids) == 2, 'Incomplete EWC series')
        info, = [r for r in bracket['series_infos'] if str(r['series_id']) == sid]
        sides = {str(info['team_id_1']), str(info['team_id_2'])}
        cutoff = micros(series['commonCutoffUtc'])
        history = [donors[r['mapId']] for r in series['minimumVerifiedHistory']]
        require(all(processed_before(clocks[r['matchId']], cutoff) for r in history), 'Late context')
        maps, baseline, bindings = dict(donors), {}, {}
        for i, t in enumerate(series['targetMaps']):
            mid = t['mapId']
            source, vector = targets[mid], vectors[mid]
            native = [r for r in timeline['rows'] if r['match_id'] == mid]
            binding = check_sides(source, native, teams, vector)
            start = micros(t['startUtc'])
            require(micros(window['from']) <= cutoff <= start < micros(window['until'])
                    and (start == cutoff) == (i == 0) and all(r['start_time'] * 10**6 == start for r in native)
                    and micros(source['cutoffAt']) == micros(vector['cutoffAt']) == cutoff
                    and t['seriesId'] == source['seriesId'] == vector['seriesId'] == sid
                    and set(source['providerTeamIds']) == sides and not vector['eligibilityReasons']
                    and source['receiptSha256'] == t['openDotaPacketSha256'] == vector['sourceReceiptSha256']
                    and vector['provenance']['minimumPlayerMaps'] >= sources['floors']['dataset']['historyMinimumProMapsPerPlayer']
                    and t['finalHeroesBySlot'] == [dict(slot=p['slot'], heroId=p['heroId']) for p in source['members']],
                    'Target facts or H2 eligibility differ')
            bindings[mid] = dict(**binding, sourceSha256=source['receiptSha256'],
                                 minimumPlayerMaps=vector['provenance']['minimumPlayerMaps'])
            maps[mid] = dict(matchId=mid, seriesId=sid, startedAtUs=str(start), players=t['finalHeroesBySlot'])
            require(coverage(history, maps[mid]) == t['verifiedEarlierCoverage'], 'Coverage differs')
            baseline[mid] = dict(nominalWindow='calibration', seriesKey=key, teamASide=binding['teamASide'],
                                 startedAt=datetime.fromisoformat(t['startUtc']).isoformat(timespec='milliseconds')
                                 .replace('+00:00', 'Z'), inputs=vector['h2'])
        require(len({v['teamAProviderId'] for v in bindings.values()}) == 1, 'Team A changed within series')
        ready, gaps, unknown, table = calibration_rows(
            {key: dict(maps=mids)}, {}, baseline, maps, builds, processing, profiles, sources, history)
        require(ready == {key: mids} and not gaps and not unknown and table['orders'] == orders
                and [r['matchId'] for r in table['rows']] == mids, 'Incomplete calibration pair')
        for row in table['rows']:
            compare_inputs(row, vectors[row['matchId']], orders['H3WithProfiles'])
        rows.extend(table['rows'])
        proofs[sid] = dict(membership=proof, bindings=bindings)
    require(proofs.keys() == SERIES and index(rows).keys() == ids and len(rows) == 12, 'Missing targets')
    merged = sorted(old + rows, key=lambda row: (row['startedAt'], row['matchId']))
    after = dict(maps=len(merged), wholeSeries=len({r['seriesKey'] for r in merged}))
    require(after == dict(maps=28, wholeSeries=14), 'Unexpected extension totals')
    return dict(format='h3-ewc-six-bo2-calibration-extension-v1', scope='retrospective_development_inputs_only',
                previousCommon=prior['verifiedCommon'], verifiedCommon=after, minimumMaps=prior['minimumMaps'],
                remainingMaps=prior['minimumMaps'] - len(merged), addedCalibrationMapIds=sorted(ids),
                targetSeries=proofs, orientation='frozen_pc2_team_order_verified_by_native_slots_and_provider_ids',
                historyAvailability='event_time_assumed_reconstructed_lineups_and_heroes', clientProfile=client,
                replayBuilds=builds, historicalClocks=clocks, historyCandidates=capture['historyCandidateCount'],
                historyRows=len(capture['history']['maps']), exclusionChecks=verified['checks'],
                wholeRegistryInventoryVerified=False, targetOutcomesIncluded=False, frozenH2Changed=False,
                featureOrder=orders, rows=merged, strictEligibleMaps=0, providerRequests=0,
                trainingPerformed=False, independentEvaluation=False, deployable=False,
                inputs={**pins, 'handoff.zip': ARCHIVE, 'manifest.json': MANIFEST, name: sha,
                        PRIOR[0].name: PRIOR[1], TABLE[0].name: TABLE[1], BRIDGE.name: digest(BRIDGE.read_bytes()),
                        PINS.name: digest(PINS.read_bytes()), **{path.name: sig for path, sig in REPORTS}})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('inputs', type=Path)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    report = build(args.inputs, args.provider_root)
    data = (json.dumps(report, indent=2, allow_nan=False) + '\n').encode()
    with args.output.open('xb') as output:
        output.write(data)
    print(json.dumps(dict(verified=report['verifiedCommon'], sha256=digest(data))))
