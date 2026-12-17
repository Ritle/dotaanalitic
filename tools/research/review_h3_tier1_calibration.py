"""Reconcile the archived Tier 1 calendar and extend retrospective calibration only."""
import argparse
from datetime import datetime, timezone
import subprocess
from collections import Counter
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import zipfile

from audit_h3_expansion import PINS, digest, exact_profiles, index, load_sources, observations
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_calibration_recovery import BRACKETS, TABLE, calibration_rows
from review_h3_1win_essence_ii import BRACKET
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_ewc_transfer import ARCHIVE, SCREEN, replay_proofs, unpack, verify_donors
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned
from review_h3_wallachia_recovery import materialize as late_table
from run_h3_discovery import candidates, map_details, read_config

MANIFEST = (EVIDENCE / 's3-04-h3-tier1-calibration-sources.json', 'dc4a712a80c0aca80905ee68e6c068b96d46abf74467c7d5abbc0a7fda8ee082')
PARENT = 's3-04-h3-ewc-six-bo2-calibration-extension.json'
REPORT_SHA = 'e0e7fb21f12291d159be3318f0c1f57fb21304c52bed1e8e90c463663089c20a'
TARGETS = {'1118203': ['8885928262', '8886005043'], '1118406': ['8886994890', '8887114313'],
           '1118668': ['8888489297', '8888592426'], '1118948': ['8889871314', '8890008812']}
VERSIONS = {'1118203': '6852', '1118406': '6852', '1118668': '6852', '1118948': '6856'}
BUILD = '6852'
DONOR = '8886567629'
LIMIT = 1788220800  # exclusive, 2026-09-01 UTC
START = 1782864000
PC2 = Path('.tools/h3-ewc-12-intake')
CACHE = Path('.tools/h3-tier1-screen')


def inventories(root, parent):
    """Exposure lists are not cohort assignments. Count their intersections separately."""
    checks = {r['source']: r for r in parent['exclusionChecks']}
    sources = {}

    def add(name, raw, inventory):
        keys = [json.loads(k) for k in inventory.get('seriesKeys', [])]
        maps = set(map(str, inventory['mapIds']))
        native = set(map(str, inventory.get('openDotaSeriesIds', [])))
        native.update(str(k[1]) for k in keys if k[0] in ('opendota', 'valve'))
        pin = checks[name]
        require(digest(raw) == pin['sha256'] and len(maps) == pin['checkedMaps']
                and len(native) == pin['checkedNativeSeries'], 'Different exposure inventory')
        sources[name] = (maps, native)

    checks_dir = root / 'checks'
    for path in (PC2 / 's304-dl30-crosscheck-after-restore-r1.json', EVIDENCE / 's3-09-series-exposure-review-r3.json',
                 checks_dir / 'pc2-h2-private-exclusions-20261205-r2.json', checks_dir / 'pc2-dl31-union-20261211-r4.json'):
        raw = path.read_bytes()
        add(path.name, raw, json.loads(raw))
    report = json.loads((checks_dir / 'bo3-capacity-r1.json').read_bytes())['reportFile']
    with zipfile.ZipFile(checks_dir / 'bo3-capacity-original.zip') as archive:
        for name in ('pc1-bo3-admission-exposure-r1.json', 'pc1-bo3-local-db-ids-20261207.json',
                     'pc1-bo3-map-index-20261207.json'):
            raw = archive.read(name)
            data = json.loads(raw)
            add(name, raw, data.get('inventory', data))
        name = 'pc1-bo3-archive-exposures-r1.json'
        raw = archive.read(name)
        for key, data in json.loads(raw).items():
            add(name + '#' + key, raw, data)
        raw = archive.read(report)
        rows = json.loads(raw)['rows']
        add(report, raw, dict(mapIds=[m for r in rows for m in r['mapIds']],
                              openDotaSeriesIds=[r['seriesId'] for r in rows if r['seriesId'] is not None]))
    require(sources.keys() == checks.keys() and len(checks) == 11, 'Incomplete exposure review')
    return sources


def series_key(sid):
    return json.dumps(['opendota', sid], separators=(',', ':'))


def calendar(provider, work, manifest, archive):
    editions = {r['openDotaLeagueId']: r['name'] for r in archive['archivedTier1CalendarMatches']}
    require(set(editions) == {'19785', '19719', '20009'}, 'Tier 1 calendar changed')
    paths = {lid: (provider / BRACKETS[lid][0], BRACKETS[lid][1]) for lid in ('19785', '19719')}
    paths['20009'] = (Path('.tools/h3-1win-20009') / BRACKET[0], BRACKET[1])
    groups, scopes = {}, {}
    for lid, (path, sha) in paths.items():
        bracket = read_pinned(path, sha)
        info = bracket['info']
        scope = dict(start=info['start_timestamp'], end=info['end_timestamp'])
        require(str(info['league_id']) == lid and info['name'] == editions[lid]
                and START <= scope['start'] < scope['end'] <= LIMIT, 'Wrong league or period')
        scopes[lid] = scope
        found = candidates(bracket, lid, scope, LIMIT)
        require(len(found) == len(bracket['series_infos']) and groups.keys().isdisjoint(found),
                'Missing or duplicate series')
        for sid, row in found.items():
            row['membership'] = source_membership(bracket, row['maps'], sid, check_score=True)['status']
        groups.update(found)
    config = work / 'calendar.json'
    config.write_bytes(canonical(dict(format='h3-replay-discovery-v1', leagues=scopes)))
    read_config(config)
    request = {sid: dict(maps=r['maps']) for sid, r in groups.items()}
    ids = [m for r in groups.values() for m in r['maps']]
    require(len(set(ids)) == len(ids) and fingerprint(request) == manifest['requestSha256']
            and set(manifest['guard']['eligible']) <= groups.keys(), 'Registry request mismatch')
    return groups, {k: v[1] for k, v in paths.items()}


def other_windows(sources, validation):
    frozen = read_pinned(*TABLE)
    train = [r for r in frozen['rows'] if r['window'] == 'train']
    late = late_table(EVIDENCE)
    require([len(train), len(validation['rows']), len(late['rows'])] == [200, 50, 57], 'Wrong partitions')
    other = [*train, *validation['rows'], *late['rows']]
    other.extend(r for r in sources['h2']['rows'] if r['nominalWindow'] != 'calibration')
    return {r['matchId'] for r in other}, {r['seriesKey'] for r in other}


def observe(sources, evidence):
    builds, clocks = observations(sources)
    for name, report in evidence.items():
        if not name.startswith(('s3-04-h3-ti-', 's3-04-h3-ewc-')):
            continue
        def add(mid, build):
            if build:
                require(builds.setdefault(mid, build) == build, 'Different server builds')
        for field in ('headers', 'replayProofs'):
            for mid, entry in report.get(field, {}).items():
                add(mid, entry['serverBuild'])
        for mid, build in report.get('replayBuilds', {}).items():
            add(mid, build)
        times = dict(report.get('historicalClocks', {}))
        if 'historicalClock' in report:
            mid = report['requiredSourceId']
            add(mid, report.get('requiredSourceReplay', report.get('requiredSource'))['serverBuild'])
            times[mid] = report['historicalClock']
        for mid, clock in times.items():
            pair = {k: clock[k] for k in ('parsedDateTime', 'statsDateTime')}
            require(clocks.setdefault(mid, pair) == pair, 'Different processing clocks')
    return builds, clocks


def new_history(receipts, screen, groups, maps, builds, clocks, parent):
    # This map was already a calibration target. Only its earlier completed facts can inform later series.
    mid = DONOR
    game = receipts[f'opendota-{mid}.json']
    match, url = map_details(game, groups['1118317'], mid, dict(end=1784761200), LIMIT)
    source, = [t for g in screen['featureReadyCandidates'] for t in g['targetMaps'] if t['mapId'] == mid]
    draft = [dict(slot=p['slot'], heroId=p['heroId']) for p in sorted(match['players'], key=lambda p: p['slot'])]
    require(builds[mid] == BUILD == source['build'] and source['locator'] == url and game['game_mode'] == 2
            and source['finalHeroesBySlot'] == draft and type(game['radiant_win']) is bool
            and int(match['startedAtUs']) == micros(source['startUtc'])
            and int(match['completedAtUs']) == micros(source['completedUtc'])
            and mid in index(parent['rows']) and mid not in maps, 'Earlier calibration source mismatch')
    match['radiantWin'] = game['radiant_win']
    clock = clock_row(match, receipts[f'stratz-{mid}.json'], earlier=True)
    clocks[mid] = {k: clock[k] for k in ('parsedDateTime', 'statsDateTime')}
    maps[mid] = match


def additional_checks(receipts, groups, provider, maps, builds, clocks):
    plan = receipts['h3-pc2-ewc-6856-replan-after-1119315-r1.json']
    leads = {p['seriesId']: p for p in plan['plans']}
    require(leads['1118948']['targetIds'] == TARGETS['1118948']
            and leads['1119035']['targetIds'] == groups['1119035']['maps'], 'Different PC2 leads')
    for mid in ['8886788497', '8889452921', '8889513730', '8889524021', '8889452983', '8890036748']:
        clock = clock_row(maps[mid], receipts[f'stratz-{mid}.json'], earlier=True)
        pair = {k: clock[k] for k in ('parsedDateTime', 'statsDateTime')}
        require(clocks.setdefault(mid, pair) == pair, 'Earlier clock conflict')
    for mid, build in [('8889452921', '6856'), ('8889513730', '6856'), ('8889524021', '6856'),
                       ('8891108843', '6857'), ('8891108985', '6857')]:
        _, url = archived_replay_receipt(maps[mid], 19785, archive_root=provider)
        replay = receipts[mid + '.json']
        require(url == replay['url'] and captured_header(mid, maps[mid], replay)['serverBuild'] == build
                and builds.setdefault(mid, build) == build, 'Different EWC history replay')
    late = '8890036748'
    delay = max(clocks[late].values()) - groups['1119035']['start']
    require(late in leads['1119035']['candidateEarlyIds'] and delay >= 0, 'Revisit EWC lead')
    return dict(rejectedHistoryPlan=dict(series='1119035', lateSource=late, delaySeconds=delay),
                boundaryHeaders={mid: builds[mid] for mid in ('8891108843', '8891108985')})


def check_targets(provider, groups, receipts, sources, maps, baseline, builds):
    ref = sources['h2']['artifacts']['features']
    features = index(read_pinned(provider.parent / ref['path'], ref['sha256'])['rows'])
    anchors = {}
    for sid, ids in TARGETS.items():
        if sid == '1118668':
            continue
        group = groups[sid]
        version = VERSIONS[sid]
        require(group['league'] == '19785' and group['maps'] == ids and group['membership'] == 'complete_map_list'
                and {k for k, r in maps.items() if r['seriesId'] == sid} == set(ids), 'Incomplete EWC series')
        organizations = set()
        end = 0
        for mid in ids:
            m, h = maps[mid], baseline[mid]
            raw, url = archived_replay_receipt(m, 19785, archive_root=provider)
            game = json.loads(raw)
            match, locator = map_details(game, group, mid, dict(end=1784761200), LIMIT)
            require(url == locator and all(m[k] == v for k, v in match.items()) and game['game_mode'] == 2
                    and end < int(m['startedAtUs']) and h['pairedEligible'] and h['seriesKey'] == series_key(sid)
                    and h['nominalWindow'] == 'calibration', 'Target or H2 binding differs')
            end = int(m['completedAtUs'])
            scenario = features[mid]['feature']['scenario']
            side = h['teamASide']
            require(side in ('radiant', 'dire') and scenario['cutoffAtUs'] == m['startedAtUs']
                    and len({p['account_id'] for p in game['players']}) == 10, 'Invalid lineup')
            for team, radiant in [('teamA', side == 'radiant'), ('teamB', side != 'radiant')]:
                expected = sorted((p['accountId'], p['heroId']) for p in scenario[team])
                actual = sorted((str(p['account_id']), p['hero_id']) for p in game['players']
                                if (p['player_slot'] < 128) == radiant)
                require(len(actual) == 5 and expected == actual, 'Account or hero mismatch')
            organizations.add((game[side + '_team_id'], h['teamAId'], h['teamBId']))
            for native in ('radiant', 'dire'):
                org = game[native + '_team_id']
                local = h['teamAId' if native == side else 'teamBId']
                require(anchors.setdefault(org, local) == local, 'Organization conflict')
            require(anchored_side(anchors, game['radiant_team_id'], game['dire_team_id']) == side, 'Side drift')
            if mid == '8886005043':
                proof = receipts['s3-04-h3-ewc-1118443-calibration-extension.json']['replayProofs'][mid]
                require(proof['frozenLocatorSha256'] == digest(raw) and proof['serverBuild'] == version,
                        'Prior replay differs')
            else:
                replay = receipts[mid + '.json']
                require(replay['url'] == url and captured_header(mid, m, replay)['serverBuild'] == version,
                        'Wrong replay version')
            require(builds.setdefault(mid, version) == version, 'Target build mismatch')
        require(len(organizations) == 1, 'Team A changed within series')
    require(len(set(anchors.values())) == len(anchors), 'Ambiguous organization')
    return anchors

def recover_pair(provider, groups, manifest, receipts, maps, baseline, builds, anchors):
    sid = '1118668'
    group = groups[sid]
    cutoff = group['start'] * 10**6
    require(group['maps'] == TARGETS[sid] and group['membership'] == 'complete_map_list'
            and sid in manifest['guard']['eligible'] and group['league'] == '19785'
            and not any(m['seriesId'] == sid for m in maps.values()), 'Invalid supplemental pair')
    targets = []
    end = 0
    for mid in group['maps']:
        game = receipts[f'opendota-{mid}.json']
        match, url = map_details(game, group, mid, dict(end=1784761200), LIMIT)
        match['receiptSha256'] = manifest['receipts'][f'opendota-{mid}.json']
        replay = receipts[mid + '.json']
        header = captured_header(mid, match, replay)
        require(mid not in baseline and mid not in maps and end < int(match['startedAtUs']) and game['game_mode'] == 2
                and header['serverBuild'] == BUILD and replay['url'] == url
                and micros(header['fetchedAt']) <= micros(manifest['guard']['checkedAt'])
                and builds.setdefault(mid, BUILD) == BUILD, 'Unverified supplemental target')
        end = int(match['completedAtUs'])
        maps[mid] = match
        players = sorted(game['players'], key=lambda p: p['player_slot'])
        require(all(type(p['account_id']) is int and 0 < p['account_id'] < 4294967295 for p in players),
                'Missing account')
        side = anchored_side(anchors, game['radiant_team_id'], game['dire_team_id'])
        targets.append(dict(matchId=mid, startedAtUs=match['startedAtUs'], receipt=match['receiptSha256'],
                            teamASide=side, players=[[str(p['account_id']), p['hero_id']] for p in players]))
    packet = dict(series=sid, targets=targets, selectedAt=manifest['guard']['checkedAt'])
    run = subprocess.run(['node', 'tools/research/recover-h3-ewc-h2.mjs', str(provider.parent)],
                         input=canonical(packet), capture_output=True, timeout=180, check=True)
    result = json.loads(run.stdout)
    require(set(result['rows']) == set(group['maps']), 'Partial H2 recovery')
    for t in targets:
        mid = t['matchId']
        row = result['rows'][mid]
        require(int(row['cutoffAtUs']) == cutoff and row['teamASide'] == t['teamASide']
                and row['minimumPlayerMaps'] >= 5, 'Wrong supplemental H2 scope')
        stamp = datetime.fromtimestamp(int(t['startedAtUs']) // 10**6, timezone.utc)
        baseline[mid] = dict(seriesKey=series_key(sid), nominalWindow='calibration', pairedEligible=True,
                             startedAt=stamp.isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
                             teamASide=row['teamASide'], inputs=row['inputs'])
    return result


def anchored_side(anchors, radiant, dire):
    require(radiant in anchors and dire in anchors and anchors[radiant] != anchors[dire], 'Unknown organization')
    return 'radiant' if int(anchors[radiant]) < int(anchors[dire]) else 'dire'


def classify(group, eligible, taken, others, baseline, maps, builds, clocks, pool):
    sid, ids = group['series'], group['maps']
    if group['membership'] != 'complete_map_list':
        return 'bracket_unverified'
    if sid in taken:
        require(set(ids) == taken[sid], 'Partial parent series')
        return 'already_in_table'
    if sid == '1118725':
        return 'pc2_review'
    if sid not in eligible:
        return 'outside_exposure_guard'
    if others[0].intersection(ids) or {series_key(sid), 'opendota:' + sid}.intersection(others[1]):
        return 'other_partition'
    if not all(mid in maps and mid in baseline and baseline[mid]['pairedEligible']
               and baseline[mid]['seriesKey'] == series_key(sid)
               and baseline[mid]['nominalWindow'] == 'calibration' for mid in ids):
        return 'missing_paired_h2'
    if not all(mid in builds for mid in ids):
        return 'missing_replay_evidence'
    cutoff = group['start'] * 10**6
    require(cutoff == int(maps[ids[0]]['startedAtUs']), 'Wrong series cutoff')
    for mid in ids:
        history = [m for m in pool if m['isPro'] is True and m['seriesId'] and m['seriesId'] != sid
                   and builds.get(m['matchId']) == builds[mid] and m['matchId'] in clocks
                   and processed_before(clocks[m['matchId']], cutoff)
                   and int(maps[mid]['startedAtUs']) - 90 * 86400 * 10**6 <= int(m['startedAtUs'])
                   < int(m['completedAtUs']) < cutoff]
        if not coverage(history, maps[mid])['covered']:
            return 'insufficient_verified_history'
    return 'ready_for_profiles'


def screen(groups, eligible, parent, others, exposures, baseline, maps, builds, clocks, pool):
    taken = {}
    for r in parent['rows']:
        taken.setdefault(json.loads(r['seriesKey'])[1], set()).add(r['matchId'])
    require(len(taken) == 14 and taken.keys() <= eligible, 'Parent scope mismatch')
    inventory, counts = {}, {}
    for sid, group in sorted(groups.items()):
        status = classify(group, eligible, taken, others, baseline, maps, builds, clocks, pool)
        counts.setdefault(group['league'], Counter())[status] += 1
        hits = [i for i, (ms, ss) in enumerate(exposures.values()) if sid in ss or ms.intersection(group['maps'])]
        inventory[sid] = dict(league=group['league'], maps=group['maps'], status=status, exposureIndexes=hits)
    require({k for k, v in inventory.items() if v['status'] == 'ready_for_profiles'} == TARGETS.keys(),
            'Review changed coverage before extending calibration')
    return inventory, counts


def build(provider):
    manifest = read_pinned(*MANIFEST)
    receipts = {}
    for name, sha in manifest['receipts'].items():
        folder = EVIDENCE if name.startswith('s3-04-') else CACHE
        receipts[name] = read_pinned(PINS if name == PINS.name else folder / name, sha)
    parent = receipts[PARENT]
    sources = load_sources()
    require(not sources['h2']['independentTest'] and not sources['h2']['syntheticOnly']
            and not parent['deployable'] and not parent['strictEligibleMaps']
            and parent['verifiedCommon'] == dict(maps=28, wholeSeries=14), 'Wrong development scope')
    with TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        groups, brackets = calendar(provider, work, manifest, receipts['h3-pc2-calibration-source-inventory-r1.json'])
        root = unpack(PC2 / 'handoff.zip', work)
        exposures = inventories(root, parent)
        screen_data = read_pinned(root / SCREEN, parent['inputs'][SCREEN])
        ctx = read_pinned(root / 'h3-context-projection-r1.json', parent['inputs']['h3-context-projection-r1.json'])
        donor_builds = replay_proofs(root, screen_data)
        verified = verify_donors(root, screen_data, sources, ctx['donors'], donor_builds)
        require(verified == parent['historicalClocks'] and donor_builds == parent['replayBuilds'],
                'Archive differs from accepted PC2 extension')
    baseline = index(sources['h2']['rows'])
    maps = index(sources['history']['maps'])
    maps.update(ctx['donors'])
    builds, clocks = observe(sources, receipts)
    new_history(receipts, screen_data, groups, maps, builds, clocks, parent)
    follow_up = additional_checks(receipts, groups, provider, maps, builds, clocks)
    anchors = check_targets(provider, groups, receipts, sources, maps, baseline, builds)
    recovered = recover_pair(provider, groups, manifest, receipts, maps, baseline, builds, anchors)
    others = other_windows(sources, receipts['s3-04-h3-dreamleague29-validation-extension.json'])
    pool = sorted(historical_pool(maps, {}, build=None), key=lambda r: (int(r['startedAtUs']), r['matchId']))
    inventory, counts = screen(groups, set(manifest['guard']['eligible']), parent, others, exposures,
                               baseline, maps, builds, clocks, pool)
    # Secondary screens supply leads, never a build inferred from the calendar.
    ewc = receipts['h3-pc2-ewc-build-sensitivity-r1.json']
    ti = receipts['h3-pc2-ti-build-boundary-screen-r1.json']
    win = receipts['h3-pc2-tier1-1win-playoffs-r1.json']
    # A boundary case can occur twice with different build hypotheses.
    ti_ids = {row['seriesId'] for row in ti['checkedSeries']}
    require(len(ti_ids) == ti['wholeSeries'] and ti_ids == {sid for sid, v in inventory.items()
            if v['league'] == '19719' and v['status'] not in ('bracket_unverified', 'missing_paired_h2')}
            and not ti['plans'] and len(ewc['series']) == 45 and len(win['playoffSeries']) == 10,
            'Secondary screening scope changed')
    for row in win['playoffSeries']:
        require(groups[row['seriesId']]['maps'] == row['mapIds']
                and not row['sensitivityAfterClockAndReplayEvidence'], 'Review 1win evidence')
    for row in ewc['series']:
        require(groups[row['seriesId']]['maps'] == [m['mapId'] for m in row['targets']], 'EWC maps differ')
        for t in row['targets']:
            if t['observedBuild'] and t['mapId'] in builds:
                require(t['observedBuild'] == builds[t['mapId']], 'Conflicting EWC header')
    names = {r['name']: r['id'] for key, cat in sources.items() if key.startswith('cat-') for r in cat.values()}
    profiles = exact_profiles(sources, names)
    client = receipts['s3-04-h3-ewc-6856.json']['client']
    require(client['build'] == '6856' and client['matches6852'] and client['resource'] == parent['clientProfile'],
            'Different 6856 hero resource')
    profiles['6856'] = profiles['6852']
    selected = {series_key(sid): groups[sid] for sid in TARGETS}
    table = compute(selected, baseline, maps, builds, clocks, profiles, sources, pool)
    proof = {}
    for sid, ids in TARGETS.items():
        cutoff = groups[sid]['start'] * 10**6
        rows = [r for r in table['rows'] if r['seriesKey'] == series_key(sid)]
        ref, = {r['catalogueRevision'] for r in rows}
        published, = [v['commit']['committer']['date'] for v in sources['refs'] if v['sha'] == ref]
        client_at = (max(client['steamTrackingCommitAt'], client['dotabuffCommitAt']) if VERSIONS[sid] == '6856'
                     else receipts['s3-04-h3-ewc-patch.json']['archiveCommitAt'])
        require(max(micros(published), micros(client_at)) < cutoff,
                'Late profile')
        history = rows[0]['historyIds']
        essential = [mid for mid in history if not all(coverage([maps[i] for i in history if i != mid],
                                                               maps[target])['covered'] for target in ids)]
        proof[sid] = dict(startUs=str(cutoff), historyIds=history, essentialHistoryIds=essential,
                          serverBuild=VERSIONS[sid], clientPublishedAt=client_at,
                          cataloguePublishedAt=published, targetReceipts={m: maps[m]['receiptSha256'] for m in ids})
    used = {mid for p in proof.values() for mid in p['historyIds']}
    donors = {mid: dict(seriesId=maps[mid]['seriesId'], startedAtUs=maps[mid]['startedAtUs'],
                         completedAtUs=maps[mid]['completedAtUs'], serverBuild=builds[mid], **clocks[mid])
              for mid in sorted(used)}
    rows = merge(parent, table, proof, donors)
    return dict(format='h3-tier1-calibration-extension-v1', otherChecks=follow_up,
                scope='retrospective_development_inputs_only',
                inputs=dict(manifest=MANIFEST[1], brackets=brackets, parent=manifest['receipts'][PARENT],
                            transfer=ARCHIVE, frozen=TABLE[1], features=sources['h2']['artifacts']['features']['sha256']),
                guard=manifest['guard'], exposureSources=list(exposures), inventory=inventory, counts=counts,
                guardRequestSha256=manifest['requestSha256'], guardMeaning='previously_exposed_development_only',
                wholeRegistryInventoryVerified=False, targetSeries=proof, historyEvidence=donors,
                previousCommon=parent['verifiedCommon'], verifiedCommon=dict(maps=len(rows), wholeSeries=18),
                minimumMaps=parent['minimumMaps'], remainingMaps=parent['minimumMaps'] - len(rows),
                historyAvailability=parent['historyAvailability'], h2Policy='frozen_per_map_R2_except_supplemental_pair_before_series',
                recoveredH2=recovered,
                h3Policy='added_rows_verified_same_build_before_series_start', featureOrder=table['orders'], rows=rows,
                addedCalibrationMapIds=sorted(m for ids in TARGETS.values() for m in ids),
                strictEligibleMaps=0, targetOutcomesIncluded=False, frozenH2Changed=False, labelBalanceChecked=False,
                trainingPerformed=False, independentEvaluation=False, deployable=False)


def compute(selected, baseline, maps, builds, clocks, profiles, sources, pool):
    def run(h2):
        ready, gaps, unknown, table = calibration_rows(selected, {}, h2, maps, builds, clocks, profiles, sources, pool)
        require(not gaps and not unknown and ready == {k: v['maps'] for k, v in selected.items()},
                'Incomplete series or missing profile')
        return table
    table = run(baseline)
    reverse = {}
    for ids in TARGETS.values():
        for mid in ids:
            row = baseline[mid]
            reverse[mid] = dict(row, teamASide='dire' if row['teamASide'] == 'radiant' else 'radiant',
                                inputs={k: -v for k, v in row['inputs'].items()})
    swapped = run(reverse)
    for r, other in zip(table['rows'], swapped['rows'], strict=True):
        require(r['matchId'] == other['matchId'] and len(r['inputs']) == 14
                and all(abs(x+y) <= 1e-12 for x, y in zip(r['inputs'], other['inputs'], strict=True)),
                'Team-swap parity failed')
    return table


def merge(parent, table, proof, donors):
    require(table['orders'] == parent['featureOrder'] and len(parent['rows']) == 28
            and len(table['rows']) == 8, 'Wrong order or partial extension')
    for sid, ids in TARGETS.items():
        group = [r for r in table['rows'] if r['seriesKey'] == series_key(sid)]
        cutoff = int(proof[sid]['startUs'])
        history = proof[sid]['historyIds']
        require([r['matchId'] for r in group] == ids and micros(group[0]['startedAt']) == cutoff
                and len(set(history)) == len(history) > 0 and not set(history).intersection(ids)
                and all(r['serverBuild'] == VERSIONS[sid] and r['historyIds'] == history and r['window'] == 'calibration'
                        and int(r['featureHistoryCutoffAtUs']) == cutoff and len(r['inputs']) == 14 for r in group),
                'Invalid target series')
        for mid in history:
            d = donors[mid]
            require(d['seriesId'] and d['seriesId'] != sid and d['serverBuild'] == VERSIONS[sid]
                    and micros(group[-1]['startedAt']) - 90 * 86400 * 10**6 <= int(d['startedAtUs'])
                    < int(d['completedAtUs']) < cutoff and processed_before(d, cutoff),
                    'Wrong build, sibling or late history')
    rows = sorted(parent['rows'] + table['rows'], key=lambda r: (r['startedAt'], r['matchId']))
    require(len(index(rows)) == 36 and len({r['seriesKey'] for r in rows}) == 18, 'Duplicate target')
    return rows


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--provider-root', type=Path, default=Path('../dotaanalitic/.tools'))
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    report = build(args.provider_root)
    require(fingerprint(report) == REPORT_SHA, 'Report drift, review before creating a new revision')
    with args.output.open('xb') as f:
        f.write(canonical(report))
    print(json.dumps(dict(**report['verifiedCommon'], remaining=report['remainingMaps'], sha256=fingerprint(report))))
