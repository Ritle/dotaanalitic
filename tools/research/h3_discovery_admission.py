"""Append complete, verified series to a versioned late development input table only."""
from hashlib import sha256
import json
from math import isclose, isfinite
from pathlib import Path
import subprocess

from build_h3_development_tables import DAY_US, PROFILE_ORDER, micros, profile_values, project_history
from collect_h3_replay_batch import canonical, digest, require, write_atomic
from h3_discovery_context import ERRORS, NODE, validate_clock
from h3_discovery_profiles import check_profile
from review_h3_ewc_clocks import coverage, processed_before
from review_h3_late_pilot_builds import captured_header

ROOT = Path(__file__).resolve().parent
WINDOW = 'development_test'


def frozen_series(row, source):
    group = source['allowed'].get(row['series'])
    if group is None:
        return None, 'outsideFrozenH2'
    if (group['league'] != row['league'] or group['seriesKey'] != json.dumps(
            ['opendota', row['series']], separators=(',', ':'))
            or [m['matchId'] for m in group['maps']] != row['maps']
            or len(set(row['maps'])) != len(row['maps'])):
        return None, 'membershipMismatch'
    return group, None


def verified_map(state, mid, record):
    match = record['match']
    raw = (state / f'opendota-{mid}.json').read_bytes()
    require(match['matchId'] == mid and match['isPro'] is True
            and sha256(raw).hexdigest() == match['receiptSha256'], 'Different map receipt')
    game = json.loads(raw)
    replay = (state / f'{mid}.json').read_bytes()
    require(sha256(replay).hexdigest() == record['replaySha256'], 'Different replay receipt')
    receipt = json.loads(replay)
    proof = captured_header(mid, match, receipt)
    require(proof['serverBuild'] == record['serverBuild'] and proof['headerSha256'] == record['headerSha256']
            and receipt['url'] == game['replay_url'] and str(game['match_id']) == mid
            and str(game['series_id']) == match['seriesId'] and game['lobby_type'] == 1
            and game['league']['tier'] in ('professional', 'premium')
            and game['start_time'] * 10**6 == int(match['startedAtUs'])
            and (game['start_time'] + game['duration']) * 10**6 == int(match['completedAtUs'])
            and match['players'] == [dict(slot=p['player_slot'], heroId=p['hero_id'], kills=p.get('kills'))
                                     for p in game['players']], 'Map proof differs')
    return game


def bind_target(target, game, match, row):
    sides = [sorted((str(p['account_id']), p['hero_id']) for p in game['players']
                    if (p['player_slot'] < 128) == radiant) for radiant in (True, False)]
    require(len({account for side in sides for account, _ in side}) == 10
            and all(len(side) == 5 for side in sides) and digest(sides) == target['lineupSha256']
            and target['matchId'] == match['matchId'] and match['seriesId'] == row['series']
            and str(game['leagueid']) == row['league'] and game['series_type'] == row['seriesType']
            and sorted([game['radiant_team_id'], game['dire_team_id']]) == row['teams']
            and micros(target['startedAt']) == int(match['startedAtUs'])
            and target['teamASide'] in ('radiant', 'dire'), 'Frozen lineup differs')
    if target['teamASide'] == 'dire':
        sides.reverse()
    return [sorted(hero for _, hero in side) for side in sides]


def eligible_donor(match, row, cutoff, oldest, clock):
    return (match['isPro'] is True and match['matchId'] not in row['maps']
            and match['seriesId'] and match['seriesId'] != row['series']
            and oldest <= int(match['startedAtUs']) < int(match['completedAtUs']) < cutoff
            and processed_before(clock, cutoff))


def prepare_series(state, row, group, results, leagues, work):
    cutoff = row['start'] * 10**6
    require(row['clockCheck']['status'] == 'verified' and int(row['clockCheck']['cutoffAtUs']) == cutoff
            and micros(group['maps'][0]['startedAt']) == cutoff, 'Wrong series cutoff')
    oldest = micros(group['maps'][-1]['startedAt']) - 90 * DAY_US
    donors, proof, versions = {}, {}, {}
    for mid in sorted(row['clockCheck']['historyIds'], key=lambda m: (int(results[m]['match']['startedAtUs']), m)):
        record = results[mid]
        match, build = record['match'], record['serverBuild']
        require(mid not in row['maps'] and match['seriesId'] != row['series'] and mid not in donors,
                'Sibling or duplicate donor')
        game = verified_map(state, mid, record)
        raw = (state / 'clocks' / f'stratz-{mid}.json').read_bytes()
        stored = work['clock-' + digest([leagues[mid], match])]
        clock = validate_clock(json.loads(raw), match, leagues[mid])
        require(sha256(raw).hexdigest() == stored['sha256'] and stored['clock'] == clock
                and str(game['leagueid']) == leagues[mid] and type(game['radiant_win']) is bool,
                'Different history receipt')
        if not eligible_donor(match, row, cutoff, oldest, clock):
            continue
        require(versions.setdefault(build, clock['gameVersionId']) == clock['gameVersionId'], 'Version conflict')
        donors[mid] = dict(match, radiantWin=game['radiant_win'])
        proof[mid] = dict(seriesId=match['seriesId'], openDota=match['receiptSha256'],
                          replay=record['replaySha256'], stratz=stored['sha256'], **clock)
    prepared, bindings, history = [], {}, {}
    for target in group['maps']:
        mid = target['matchId']
        record = results[mid]
        match, build = record['match'], record['serverBuild']
        game = verified_map(state, mid, record)
        sides = bind_target(target, game, match, row)
        require(row['builds'][mid] == build and int(match['startedAtUs']) >= cutoff, 'Target build or time differs')
        ids = sorted({p['heroId'] for m in row['maps'] if row['builds'][m] == build
                      for p in results[m]['match']['players']})
        path = state / 'profiles' / ('profile-' + digest([build, row['start'], ids]) + '.json')
        profile = json.loads(path.read_bytes())
        require(profile['build'] == build and digest(profile) == row['profileCheck'][build]['sha256']
                and all(micros(profile[k]['publishedAt']) < cutoff for k in ('tracker', 'client', 'catalogue'))
                and check_profile(profile, match), 'Profile differs')
        cards = profile['heroes']
        values = profile_values({build: {int(k): v for k, v in cards.items()}}, build, sides, cards)
        selected = [d for hid, d in donors.items() if results[hid]['serverBuild'] == build
                    and hid in row['possibleHistory'][mid]['historyIds']]
        measured = coverage(selected, match)
        require(values is not None and measured['covered'], 'Insufficient same-build history')
        for d in selected:
            history[d['matchId']] = project_history(d)
        prepared.append(dict(matchId=mid, seriesKey=group['seriesKey'], window=WINDOW, startedAt=target['startedAt'],
                             teamASide=target['teamASide'], featureHistoryCutoffAtUs=str(cutoff),
                             serverBuild=build, catalogueRevision=profile['catalogue']['revision'],
                             teamA=sides[0], teamB=sides[1], historyIds=measured['historyIds'],
                             h2=target['h2'], profiles=values))
        bindings[mid] = dict(openDota=match['receiptSha256'], replay=record['replaySha256'], profile=digest(profile))
    return prepared, history, dict(targets=bindings, donors={m: proof[m] for m in history})


def verify_vectors(common, rows, reversed_rows):
    require(len(common) == len(rows) == len(reversed_rows), 'Incomplete series')
    for target, row, other in zip(common, rows, reversed_rows, strict=True):
        values = row['inputs']
        require(target['matchId'] == row['matchId'] == other['matchId']
                and values[:2] == target['h2'] and values[6:] == target['profiles']
                and len(values) == len(other['inputs']) == 14
                and all(type(x) in (float, int) and isfinite(x) and isclose(x, -y, rel_tol=0, abs_tol=1e-12)
                        for x, y in zip(values, other['inputs'], strict=True)), 'Feature parity differs')


def materialize(kernel, orders, common, history, node=NODE):
    def compute(rows):
        data = canonical(dict(history=history, common=rows, h2Order=orders['H2'], profileOrder=PROFILE_ORDER))
        out = subprocess.run([node, str(kernel)], input=data, capture_output=True, timeout=20, check=True)
        result = json.loads(out.stdout)
        require(result['orders'] == orders, 'Feature order differs')
        return result['rows']

    rows = compute(common)
    reverse = [dict(t, teamA=t['teamB'], teamB=t['teamA'], h2=[-x for x in t['h2']],
                    profiles=[-x for x in t['profiles']]) for t in common]
    verify_vectors(common, rows, compute(reverse))
    return rows


def extend(state, queue, results, source, kernel, *, node=NODE):
    require(source['format'] == 'h3-late-source-v1' and source['inputs']['kernel'] == sha256(kernel.read_bytes()).hexdigest(),
            'Unverified feature builder')
    leagues = {mid: r['league'] for r in queue['series'] for mid in r['maps']}
    work = json.loads((state / 'context.json').read_bytes())
    rows, evidence = list(source['rows']), {}
    seen = {r['matchId'] for r in rows}
    keys = {r['seriesKey'] for r in rows}
    require(len(rows) == len(seen) == 35 and len(keys) == 16, 'Wrong late baseline')
    for row in queue['series']:
        if row.get('contextStatus') != 'contextVerified':
            continue
        group, reason = frozen_series(row, source)
        if reason:
            row['lateStatus'] = reason
            continue
        require(seen.isdisjoint(row['maps']) and group['seriesKey'] not in keys, 'Repeated series')
        try:
            common, history, proof = prepare_series(state, row, group, results, leagues, work)
            additions = materialize(kernel, source['featureOrder'], common, history, node)
        except (*ERRORS, subprocess.SubprocessError) as error:
            row['lateStatus'] = 'needsReview'
            row['lateError'] = str(error) if isinstance(error, ValueError) and type(error) is ValueError else type(error).__name__
            continue
        rows.extend(additions)
        seen.update(row['maps'])
        keys.add(group['seriesKey'])
        evidence[row['series']] = proof
        row['lateStatus'] = 'included'
    rows.sort(key=lambda r: (r['startedAt'], r['matchId']))
    report = dict(format='h3-late-development-v1', scope='previously_exposed_development_only', window=WINDOW,
                  inputs=source['inputs'], projectionSha256=digest(source), featureOrder=source['featureOrder'],
                  previousCommon=dict(maps=35, wholeSeries=16), common=dict(maps=len(rows), wholeSeries=len(keys)),
                  missingMaps=max(0, source['minimumMaps'] - len(rows)),
                  missingSeries=max(0, source['minimumSeries'] - len(keys)), additions=evidence, rows=rows,
                  strictEligibleMaps=0, trainingPerformed=False, independentTestPerformed=False, deployable=False)
    return report


def publish_revision(state, queue, results, root=ROOT):
    source = json.loads((root / 'h3-late-inputs.json').read_bytes())
    report = extend(state, queue, results, source, root / 'h3-kernel.mjs')
    versions = state / 'late-versions'
    versions.mkdir(exist_ok=True)
    checksum = digest(report)
    path = versions / (checksum + '.json')
    if not path.exists():
        write_atomic(path, canonical(report))
    require(sha256(path.read_bytes()).hexdigest() == checksum, 'Stored revision differs')
    queue.update(lateDevelopment=report, lateDevelopmentSha256=checksum)
