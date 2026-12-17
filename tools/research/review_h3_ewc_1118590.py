"""Reproduce the two conditional EWC rows offline. Neither PC2 code nor target labels are inputs."""
import argparse
import base64
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import zipfile

from audit_h3_expansion import digest, exact_profiles, index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_calibration_recovery import calibration_rows
from review_h3_ewc_1118459 import PRIOR
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_ewc_openers import archive_game, group_for, REPORT_SHA as PREVIOUS
from review_h3_ewc_transfer import compare_inputs
from review_h3_late_pilot_builds import read_pinned
from review_h3_replay_header import header
from review_h3_tier1_calibration import MANIFEST, PC2, anchored_side, other_windows, series_key
from run_h3_discovery import map_details, read_config

SID, IDS = '1118590', ['8888173515', '8888279558']
DONORS = ['8885252329', '8885473599', '8885871759', '8886788497']
WORK = Path('.tools/h3-ewc-1118590-pc1')
PAIR = (Path('.tools/h3-ewc-first-maps/pc2-1118590.json'),
        '241864230efa3be67624fb9b7851599459dac3168198f54c3eff96bb62731689')
PAIRED = '417460de5a8b2616c12c3a9c58cf9afd56c785f504dad30bc9c6d618fed79615'
CAPTURE = '2f8f50f62f1c367899fe9c7834aef3f42738582fa2703bcfe011d5ada2a6bc18'
SOURCES = (EVIDENCE / 's3-04-h3-ewc-1118590-sources.json',
           'feae3ba172eff314738d6b421dd636aaab9c7a8df14a95c27598e2e950a11718')
VERIFIED = (WORK / 'verified.json', 'a034f903014be6959a5119f0205b5947846742c693dc370f1b84566d6e3ddd41')
EXTRA = (WORK / 'opendota-8885252329.json', '617c2bb3d240d1dbf47f7f0cce6df2856d65151ab0f691025a9fe26e218c2b68')
GUARD = dict(eligible=["1105046","1105355","1118051","1118085","1118100","1118190","1118338","1118356","1118590"], checkedAt='2026-12-17T11:50:15Z',
             revisions=45, claimsInstalled=False, inventorySha256='116be35eefacc3b8d15ade320cda90bf050c03a34e2ac1639106c119e0260e56')
SELECTED = '2026-12-17T11:50:30Z'
REPORT_SHA = '5449f0c6073bd96239913a5783fee3bb9533d1d10837a8754feacf11ef5a587b'


def boundaries(provider, scope, brackets, sources, parent, donors):
    groups = {**scope['history'], **scope['target'], **{m['seriesId']: [k] for k, m in donors.items()}}
    require(sorted(groups) == GUARD['eligible'] and scope['target'] == {SID: IDS}
            and all(len(ids) == 2 for ids in scope['history'].values())
            and len({mid for ids in groups.values() for mid in ids}) == 14, 'Scope or exposure changed')
    guard = read_pinned(provider / 'dl30-round2-input-audit-r2.json', scope['reservedReviewSha256'])
    path, sha = guard['inputs']['reserved']
    reserved = read_pinned(provider.parent / path, sha)
    blocked, series = set(reserved['excludedIds']), set(reserved['excludedSeries'])
    for k in ('originalMapTest', 'repeatMapTest', 'localTests'):
        path, sha = guard['historyReview']['sources'][k]
        audit = read_pinned(provider.parent / path, sha)
        for v in audit['rows'] if k == 'localTests' else audit['ledger']:
            blocked.add(v['mapId'] if k == 'localTests' else v['matchId'])
            series.add('opendota:' + str(v['seriesId']) if k == 'localTests' else v['seriesKey'])
    leagues = {k: dict(start=b['info']['start_timestamp'], end=b['info']['end_timestamp']) for k,b in brackets.items()}
    with TemporaryDirectory() as tmp:
        path = Path(tmp) / 'scope.json'
        path.write_bytes(canonical(dict(format='h3-replay-discovery-v1', leagues=leagues)))
        read_config(path)
    name = 's3-04-h3-dreamleague29-validation-extension.json'
    other, other_series = other_windows(sources, read_pinned(EVIDENCE / name, read_pinned(*MANIFEST)['receipts'][name]))
    require(not set(leagues).intersection(guard['historyReview']['protectedLeagues']), 'Reserved league')
    for sid, ids in groups.items():
        keys = {series_key(sid), 'opendota:' + sid}
        require(not blocked.intersection(ids) and not series.intersection(keys)
                and not other.intersection(ids) and not other_series.intersection(keys), 'Protected history')
        if sid in scope['history'] or sid == SID:
            require(not any(r['matchId'] in ids or r['seriesKey'] in keys for r in parent['rows']),
                    'Existing calibration target')


def validate_series(sid, ids, bracket, games, league):
    info, = [v for v in bracket['series_infos'] if str(v['series_id']) == sid]
    kind = 1 if league == '19699' else 3
    require(len(ids) == len(set(ids)) == 2 and info['match_ids'] == ids and info['series_type'] == kind,
            'Incomplete Valve series')
    if kind == 3:
        group_for(bracket, sid, ids)
    group = dict(series=sid, league=league, seriesType=kind, maps=ids, start=info['start_time'],
                 teams=sorted([info['team_id_1'], info['team_id_2']]))
    end, winners, matches = 0, [], {}
    for mid in ids:
        g = games[mid]
        row, _ = map_details(g, group, mid, dict(end=bracket['info']['end_timestamp']), 1783598788)
        require(type(g['radiant_win']) is bool and g['game_mode'] == 2 and int(row['startedAtUs']) > end
                and int(row['completedAtUs']) < 1783598788000000, 'Invalid early game')
        end = int(row['completedAtUs'])
        winners.append(g['radiant_team_id' if g['radiant_win'] else 'dire_team_id'])
        matches[mid] = row
    # The qualifier has series_infos but no bracket node. Restrict its use to history.
    if kind == 1:
        require(len(set(winners)) == 1, 'Unfinished qualifier BO3')
    return matches


def validate_history(scope, receipts, brackets, source, accounts):
    raw = read_pinned(WORK / 'early.json', scope['earlyIndexSha256'])
    require(digest(raw['body'].encode()) == raw['sha256'], 'Explorer response changed')
    rows = json.loads(raw['body'])['rows']
    known = {r['externalAccountId'] for r in source['identities'] if r['status'] == 'verified'}
    candidates = index(source['candidates'])
    shared = [r for r in rows if accounts <= set(r['accounts'])]
    selected = {r['match_id']: r for r in shared if r['series_id'] not in (None, '0')
                and len(set(r['accounts'])) == 10 and set(r['accounts']) <= known and r['match_id'] not in candidates}
    require(len(rows) == len({r['match_id'] for r in rows}) == 1038 and all(r['total'] == len(rows) for r in rows)
            and len(shared) == 14 and len(selected) == 8 and selected.keys() == receipts.keys(), 'Screen changed')
    verified = read_pinned(*VERIFIED)
    maps = index(verified['maps'])
    require(maps.keys() == selected.keys() and micros(verified['at']) <= micros(SELECTED), 'Verifier scope changed')
    audit = {}
    for sid, ids in scope['history'].items():
        league = selected[ids[0]]['leagueid']
        games = {mid: read_pinned(WORK / f'opendota-{mid}.json', receipts[mid]['openDota']) for mid in ids}
        matches = validate_series(sid, ids, brackets[league], games, league)
        for mid, m in matches.items():
            r, v, g = selected[mid], maps[mid], games[mid]
            native = sorted(g['players'], key=lambda p: p['player_slot'])
            slots = [(p['player_slot'], str(p['account_id']), p['hero_id']) for p in native]
            require(r['series_id'] == sid and r['leagueid'] == league and r['slots'] == SLOTS
                    and len({slot < 128 for slot, account, _ in slots if account in accounts}) == 1
                    and slots == list(zip(r['slots'], r['accounts'], r['heroes'], strict=True))
                    == [(p['slot'], p['accountId'], p['heroId']) for p in verified['heroes'][mid]]
                    and all(str(r[k]) == str(g[k]) for k in ('start_time','duration','game_mode','lobby_type',
                                                              'radiant_team_id','dire_team_id'))
                    and v['payloadSha256'] == receipts[mid]['openDota'] and v['seriesKey'] == 'opendota:' + sid
                    and v['teamAWon'] == g['radiant_win'] and v['isPro'] is True
                    and v['startedAtUs'] == m['startedAtUs'] and v['completedAtUs'] == m['completedAtUs']
                    and int(v['fetchedAtUs']) == micros(receipts[mid]['savedAt']), 'Early map receipt mismatch')
            st = read_pinned(WORK / f'stratz-{mid}.json', receipts[mid]['stratz'])
            clock = clock_row(m, st, True, league=int(league), version=187 if league == '19699' else 188)
            require(processed_before(clock, 1783598788000000), 'Late processing')
            audit[mid] = dict(seriesId=sid, league=league, completedAtUs=m['completedAtUs'], **clock)
    return dict(screened=len(rows), shared=len(shared), verified=len(audit), verifiedAt=verified['at'],
                earlyIndexFetchedAt=raw['fetchedAt'], history=audit)


def read_packet():
    packet = read_pinned(*PAIR)
    require(packet['seriesId'] == SID and not packet['targetOutcomesIncluded'] and not packet['deployable']
            and packet['expectedReportSha256'] == PAIRED and packet['independentDisposition'] ==
            'excluded_as_previously_exposed', 'Unexpected PC2 packet')
    files = {}
    for entry in packet['files']:
        data = base64.b64decode(entry['bytesBase64'], validate=True)
        require(entry['name'] not in files and digest(data) == entry['sha256'], 'Attachment drift')
        files[entry['name']] = data
    require(digest(files['paired-inputs-final.json']) == PAIRED, 'Different PC2 values')
    return {k[:-5]: json.loads(v) for k,v in files.items() if k.endswith('.json')}


def replay_header(receipt, url):
    data = base64.b64decode(receipt['headerBytesBase64'], validate=True)
    parsed = header(data)
    require(receipt['httpStatus'] == 206 and receipt['url'] == url and micros(receipt['fetchedAt']) <= micros(SELECTED)
            and digest(data) == receipt['headerBytesSha256'] and parsed == receipt['header']
            and parsed['directoryVersion'] == '6852', 'Wrong build or header bytes')
    return parsed['headerSha256']


def hero_history(files, context, archive, bracket, cutoff):
    proof = read_pinned(*PRIOR)['historyEvidence']
    maps, clocks = {}, {}
    require(set(context['donors']) == set(DONORS), 'Unexpected donor')
    for mid in DONORS:
        donor = context['donors'][mid]
        clock = context['donorClocks'][mid]
        if mid == DONORS[0]:
            g = read_pinned(*EXTRA)
            info, = [v for v in bracket['series_infos'] if mid in v['match_ids']]
            group = group_for(bracket, donor['seriesId'], info['match_ids'])
            row, url = map_details(g, group, mid, dict(end=bracket['info']['end_timestamp']), cutoff//10**6)
            replay_header(context['newEvidence']['replayHeader'], url)
            stored = files['od-' + mid]
            require(stored['lineup'] == row['players'] and stored['sha256'] == donor['receiptSha256']
                    and all(donor[k] == v for k,v in row.items()) and donor['radiantWin'] == g['radiant_win'],
                    'PC2 extra donor differs')
            evidence = clock_row(row, files['stratz-' + mid], True)
        else:
            evidence = proof[mid]
            require(evidence['serverBuild'] == '6852' and all(donor[k] == archive[mid][k] for k in
                    ('matchId','seriesId','players','startedAtUs','completedAtUs','receiptSha256','radiantWin')),
                    'Archive donor differs')
        require(clock['build'] == '6852' and processed_before(evidence, cutoff)
                and all(clock[k] == evidence[k] for k in ('parsedDateTime','statsDateTime')), 'Late donor')
        maps[mid] = donor
        clocks[mid] = {k: clock[k] for k in ('parsedDateTime','statsDateTime')}
    return maps, clocks


def targets_for_h2(group, archive, files, context, source, provider):
    teams = {int(r['providerTeamId']):r['teamId'] for r in files['team-binding']['teams']}
    candidates = index(source['candidates'])
    maps, targets, end, lineup = {}, [], 0, None
    for mid in IDS:
        g = archive_game(archive[mid], provider)
        m, url = map_details(g, group, mid, dict(end=1784761200), 1788220800)
        t, = [r for r in context['targets'] if r['mapId'] == mid]
        replay_header(t['header'], url)
        require(g['game_mode'] == 2 and int(m['startedAtUs']) > end and all(archive[mid][k] == v for k,v in m.items()),
                'Changed target or overlapping games')
        native = sorted(g['players'], key=lambda p:p['player_slot'])
        r = files['od-' + mid]
        require([p['player_slot'] for p in native] == SLOTS and r['lineup'] == [
                dict(slot=p['player_slot'], heroId=p['hero_id'], accountId=str(p['account_id'])) for p in native]
                and all(type(p['account_id']) is int and 0 < p['account_id'] < 4294967295 for p in native),
                'Native slots or accounts differ')
        org = [g['radiant_team_id'], g['dire_team_id']]
        binding = [teams[k] for k in org]
        require(binding == [candidates[mid]['radiantTeamId'], candidates[mid]['direTeamId']]
                and list(map(str,org)) == r['providerTeamIds'], 'Team binding differs')
        current = {(org[int(p['player_slot'] >= 128)],p['account_id']) for p in native}
        require(len(current) == 10 and (lineup is None or lineup == current), 'Lineup change')
        lineup, end = current, int(m['completedAtUs'])
        maps[mid] = m
        targets.append(dict(matchId=mid, startedAtUs=m['startedAtUs'], receipt=archive[mid]['receiptSha256'],
                            teams=binding, slots=SLOTS, teamASide=anchored_side(teams,*org),
                            players=[[str(p['account_id']),p['hero_id']] for p in native]))
    return maps, targets


def recover(provider, targets):
    with zipfile.ZipFile(PC2 / 'handoff.zip') as archive, TemporaryDirectory() as tmp:
        name, = [n for n in archive.namelist() if n.startswith('ewc/') and n.endswith('h2-private-local-capture-r1.json')]
        data = archive.read(name)
        require(digest(data) == CAPTURE, 'Different PC2 history')
        capture = Path(tmp) / 'capture.json'
        capture.write_bytes(data)
        cmd = ['node', 'tools/research/recover-h3-ewc-1118590-h2.mjs', provider.parent, VERIFIED[0], capture]
        result = subprocess.run(cmd, input=canonical(dict(targets=targets, selectedAt=SELECTED)), stdout=subprocess.PIPE,
                                check=True, timeout=120)
    return json.loads(result.stdout)


def join(parent, table, cutoff):
    rows = table['rows']
    require(parent['featureOrder'] == table['orders'] and len(parent['rows']) == 40
            and [r['matchId'] for r in rows] == IDS and micros(rows[0]['startedAt']) == cutoff < micros(rows[1]['startedAt'])
            and [r['teamASide'] for r in rows] == ['dire','radiant']
            and all(r['seriesKey'] == series_key(SID) and r['window'] == 'calibration' and r['serverBuild'] == '6852'
                    and int(r['featureHistoryCutoffAtUs']) == cutoff and r['historyIds'] == DONORS
                    and len(r['inputs']) == 14 for r in rows), 'Incomplete or invalid EWC pair')
    combined = sorted(parent['rows'] + rows, key=lambda r: (r['startedAt'],r['matchId']))
    require(len(index(combined)) == 42 and len({r['seriesKey'] for r in combined}) == 21, 'Duplicate target')
    return combined


def build(provider):
    receipts = read_pinned(*SOURCES)
    scope = read_pinned(EVIDENCE / 's3-04-h3-ewc-1118590-scope.json', receipts['scopeSha256'])
    source = read_pinned(provider / 's304-history-coverage-source-r1.json', scope['catalogueSha256'])['source']
    parent = read_pinned(EVIDENCE / 's3-04-h3-ewc-openers-calibration.json', PREVIOUS)
    brackets = {k: read_pinned(provider / p, scope['brackets'][k]) for k,p in
                [('19785','h3-gqueue-brackets/19785.json'), ('19699','h2-membership-valve-20261123/19699.json')]}
    sources, files = load_sources(), read_packet()
    context = files['h3-context-projection-r1']
    boundaries(provider, scope, brackets, sources, parent, context['donors'])
    bracket, archive = brackets['19785'], index(sources['history']['maps'])
    group = group_for(bracket, SID, IDS)
    cutoff = group['start'] * 10**6
    require(cutoff == micros(scope['cutoffAt']) == 1783598788000000, 'Wrong series cutoff')
    maps, targets = targets_for_h2(group, archive, files, context, source, provider)
    accounts = {targets[0]['players'][i][0] for i in (1,2,4)}
    audit = validate_history(scope, receipts['receipts'], brackets, source, accounts)
    donors, clocks = hero_history(files, context, archive, bracket, cutoff)
    recovered = recover(provider, targets)
    baseline, frozen = {}, index(sources['h2']['rows'])
    vectors = index(files['paired-inputs-final']['rows'])
    for t, coverage in zip(targets,files['local-history-coverage']['rows'],strict=True):
        mid = t['matchId']
        h2 = recovered['rows'][mid]
        v = vectors[mid]
        require(coverage['matchId'] == mid and [(p['slot'],p['frozenEligibleMaps']) for p in coverage['deficits']]
                == [(p['slot'],p['before']) for p in h2['deficits']] and v['h2'] is None
                and v['eligibilityReasons'] == ['INSUFFICIENT_PLAYER_HISTORY'] and micros(v['cutoffAt']) == cutoff
                and v['provenance']['historyMaps'] == h2['pc2Control']['before']['nRaw']
                and h2['after']['playersMeetingMinimum'] == h2['pc2Control']['after']['playersMeetingMinimum'] == 10,
                'PC2 shortage or player coverage differs')
        baseline[mid] = dict(seriesKey=series_key(SID), nominalWindow='calibration', teamASide=t['teamASide'],
                             startedAt=frozen[mid]['startedAt'], inputs=h2['inputs'])
    names = {r['name']: r['id'] for key, cat in sources.items() if key.startswith('cat-') for r in cat.values()}
    profiles = exact_profiles(sources, names)
    full = {**maps, **donors}

    def compute(rows):
        key = series_key(SID)
        ready, gaps, unknown, table = calibration_rows({key:group}, {}, rows, full, dict.fromkeys(full, '6852'),
                                                      clocks, profiles, sources, list(donors.values()))
        require(not gaps and not unknown and ready == {key:IDS}, 'Insufficient H3 coverage')
        return table
    table = compute(baseline)
    reverse = compute({mid:dict(r, teamASide='dire' if r['teamASide'] == 'radiant' else 'radiant',
                                inputs={k:-x for k,x in r['inputs'].items()}) for mid,r in baseline.items()})
    for r, swap in zip(table['rows'], reverse['rows'], strict=True):
        mid = r['matchId']
        v = vectors[mid]
        published, = [c['commit']['committer']['date'] for c in sources['refs'] if c['sha'] == r['catalogueRevision']]
        require(micros(published) < cutoff and mid == swap['matchId']
                and all(abs(x+y) <= 1e-12 for x,y in zip(r['inputs'],swap['inputs'],strict=True)), 'Team parity')
        compare_inputs(r, dict(v, h3={**baseline[mid]['inputs'], **v['h3Extras']}), table['orders']['H3WithProfiles'])
    rows = join(parent, table, cutoff)
    return dict(format='h3-ewc-1118590-calibration-v1', scope=parent['scope'], previousCommon=parent['verifiedCommon'],
                verifiedCommon=dict(maps=42, wholeSeries=21), minimumMaps=50, remainingMaps=8, selectedAt=SELECTED,
                inputs=dict(parent=PREVIOUS, packet=PAIR[1], paired=PAIRED, sourceManifest=SOURCES[1], pc2History=CAPTURE,
                            verifiedHistory=VERIFIED[1], extraDonor=EXTRA[1], prior=PRIOR[1]),
                guard=GUARD, wholeRegistryInventoryVerified=False, historyAvailability=parent['historyAvailability'],
                recovered=recovered, earlyMaps=audit, historyEvidence=clocks, commonCutoffAtUs=str(cutoff),
                h2PolicyForAddedRows='pc1_r2_plus_eight_verified_maps_before_first_map_excluding_whole_series',
                frozenH2Changed=False, addedCalibrationMapIds=IDS, featureOrder=table['orders'], rows=rows,
                independentDisposition='excluded_as_previously_exposed', targetOutcomesIncluded=False,
                strictEligibleMaps=0, trainingPerformed=False, independentEvaluation=False,
                labelBalanceChecked=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build(Path('../dotaanalitic/.tools'))
    require(fingerprint(result) == REPORT_SHA, 'Unexpected calibration revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(**result['verifiedCommon'], sha256=fingerprint(result))))
