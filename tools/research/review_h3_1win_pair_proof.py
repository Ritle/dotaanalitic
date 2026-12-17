"""Audit league evidence and quarantine dependent whole series without changing frozen H3 inputs."""
import argparse
import base64
import json
from pathlib import Path

from audit_h3_expansion import digest, load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_ewc_clocks import body, coverage, processed_before
from review_h3_late_pilot_builds import read_pinned
import review_h3_1win_asgard as asgard
import review_h3_1win_calibration as win
import review_h3_1win_lunar as lunar
import review_h3_1win_rolling as rolling
import review_h3_1win_spectral as spectral

WORK = Path('.tools/h3-1win-pair-proof')
GROUPS = {'1126278': ['8923518582', '8923594410'], '1126853': ['8926090488', '8926229092', '8926374487']}
LEAGUES = {'1126278': '19937', '1126853': '20026'}
IDS = sorted(k for ids in GROUPS.values() for k in ids)
ASGARD, LUNAR = '8926229092', '8923594410'
PINS = {
    'guard': '974c76469738c0778c16fe3b14a0fb2347e94a13bd8f4a6f3674871cace47b06',
    'index': '96e6a99af9eaf89e5a591dbd1774b9923fef2c55de3aeb233b119594a4614eab',
    'lookup': '1d7fa21373f55f901db684e3de035869ec06d438d4c388ff6c27b30a57243d78',
    'stratz': '0c41427b6b142978bd9164d06d6f82af2043ed284972be14432173fef7a87823',
    'maps': '5b5155badd33dca78539a5beab2975463227ea49fdfdd07d37ddaec1aa66b9eb',
    'spec': '909224957b40bad4567588bee1d4a0d3888e965433bfb0ace938c771a400615f',
    'schema': 'c9911b57ef019893f846281ea1e27dcd1546b59160a45859f1ffe2a3f14ca1d7',
    'clocks-1': '8e6a9680458330781497ce66f92d13bb10902b56bd29b3eb9fc435294a2ef3c2',
    'clocks-2': '9a0664a783eee08577b9c53efe83dc502b258a498ec1eb4da337c7f4d367b2a5',
    'earlier': '1a7698b7b2baf99244ca936105c25da15ef99a03a00c3ccb201732b8f32b812d',
}
GRAPH = 'https://api.stratz.com/graphql'
CLOCK_FIELDS = 'id seriesId leagueId startDateTime durationSeconds gameVersionId parsedDateTime statsDateTime'
REPORT_SHA = '1193b8d4712acb5f07ca21b9cc032676dcd78ed617f05d06d2c3100e11570b73'


def receipt(name):
    return read_pinned(WORK / (name + '.json'), PINS[name])


def registry():
    snapshot = receipt('guard')
    earlier = read_pinned(lunar.WORK/'guard.json', lunar.GUARD)
    index = receipt('index')
    require(all(snapshot[k] == earlier[k] for k in ('inventory', 'revisions'))
            and index['ids'] == IDS and not index['found']
            and micros(earlier['observedAt']) < micros(snapshot['observedAt']) <= micros(index['observedAt']),
            'Review exposure and shared map pointers')
    known = snapshot['inventory']
    require(set(IDS).intersection(known['mapIds']) == {'8926090488', '8926374487'}
            and {'1126853'} == set(GROUPS).intersection(known['openDotaSeriesIds']), 'Different registration')
    return snapshot, micros(index['observedAt'])


def check_graph(source, query, keys, lower):
    data = body(source)
    require(source['url'] == GRAPH and source['query'] == query and lower <= micros(source['fetchedAt'])
            and not data.get('errors') and set(data['data']) == set(keys), 'Unexpected STRATZ projection')
    return data['data']


def explorer(lower):
    r = receipt('lookup')
    page = json.loads(r['body'])
    query = f"""SELECT l.leagueid::text,l.tier,m.match_id::text,m.series_id::text,m.start_time,m.duration,m.game_mode,m.lobby_type,m.radiant_team_id::text,m.dire_team_id::text,m.cluster,m.replay_salt
FROM leagues l LEFT JOIN matches m ON m.leagueid=l.leagueid AND m.match_id IN ({','.join(IDS)})
WHERE l.leagueid IN (19937,20026)
ORDER BY l.leagueid,m.match_id LIMIT 8"""
    require(r['query'] == query and digest(r['body'].encode()) == r['sha256']
            and micros(r['fetchedAt']) >= lower and page['err'] is None
            and page['rowCount'] == len(page['rows']) == 4, 'Changed OpenDota lookup')
    empty, *found = page['rows']
    require(empty['leagueid'] == '19937' and all(v is None for k,v in empty.items() if k not in ('leagueid','tier'))
            and all(v['tier'] == 'excluded' for v in page['rows'])
            and [v['match_id'] for v in found] == GROUPS['1126853'], 'Reassess tiers or new Lunar locator')
    return {v['match_id']: v for v in found}, r['fetchedAt']


def locator_scope():
    spec, columns = receipt('spec'), receipt('schema')
    require(spec['url'] == 'https://api.opendota.com/api' and columns['url'] == spec['url'] + '/schema',
            'Unexpected metadata origin')
    paths = body(spec)['paths']
    locations = [r['table_name'] for r in body(columns) if r['column_name'] == 'replay_salt']
    require(not any('replay' in k.lower() for k in paths) and locations == ['matches'],
            'Check additional documented replay sources')
    return dict(apiPaths=len(paths), replaySaltTables=locations, completeMatchRequested=False)


def match_projection(lower):
    query = 'query H3PairEvidence { ' + ' '.join(
        f'l{lid}:league(id:{lid}) {{ id tier series(seriesId:{sid},take:1,skip:0) {{ id leagueId teamOneId '
        'teamTwoId matches { id seriesId leagueId radiantTeamId direTeamId startDateTime durationSeconds '
        'gameMode lobbyType gameVersionId parsedDateTime statsDateTime clusterId replaySalt '
        'players { playerSlot heroId } } } }' for sid,lid in LEAGUES.items()) + ' }'
    original = receipt('stratz')
    data = check_graph(original, query, ['l'+k for k in LEAGUES.values()], lower)
    require(all(r is None for r in data.values()), 'Review additional STRATZ league evidence')
    fields = ('id seriesId leagueId league { id tier } radiantTeamId direTeamId startDateTime durationSeconds '
              'gameMode lobbyType gameVersionId parsedDateTime statsDateTime clusterId replaySalt '
              'players { playerSlot heroId }')
    query = 'query H3PairMaps { ' + ' '.join(f'm{k}:match(id:{k}) {{ {fields} }}' for k in IDS) + ' }'
    src = receipt('maps')
    return check_graph(src, query, ['m'+k for k in IDS], micros(original['fetchedAt'])), src['fetchedAt']


def corroborate(mid, m, prior, row, explorer_row):
    """Bind the same draft to the series across receipts, independently of its pro status."""
    same = ('matchId', 'leagueId', 'seriesId', 'startedAtUs', 'completedAtUs', 'players')
    require(all(m[k] == prior[k] for k in same) and m['matchId'] == mid and m['gameVersionId'] == 189,
            'Draft, time or series changed')
    teams = [row['radiantTeamId'], row['direTeamId']]
    require(row['league'] is None and row['replaySalt'] is None and type(row['clusterId']) is int
            and row['clusterId'] > 0 and all(type(t) is int and t > 0 for t in teams)
            and len(set(teams)) == 2, 'Review new evidence or incomplete teams')
    if explorer_row is not None:
        od = explorer_row
        require((od['match_id'], od['leagueid'], od['series_id']) == (mid, m['leagueId'], m['seriesId'])
                and (od['game_mode'], od['lobby_type']) == (2, 1)
                and (od['start_time'], od['duration']) == (row['startDateTime'], row['durationSeconds'])
                and od['cluster'] == row['clusterId'] and type(od['replay_salt']) is int and od['replay_salt'] > 0
                and [od['radiant_team_id'], od['dire_team_id']] == list(map(str, teams)), 'Provider conflict')
    return sorted(map(str, teams))


def check_groups(ctx, archive, leads, drafts, versions, times, lower):
    od, od_at = explorer(lower)
    maps, at = match_projection(micros(od_at))
    page = read_pinned(asgard.WORK/'drafts.json', asgard.DRAFTS)
    rows = asgard.calendar.explorer_rows(page, asgard.query(archive['receipts']['supplement']))
    prior = {**drafts, **ctx.donors,
             ASGARD: asgard.unconfirmed(next(v for v in rows if v['match_id'] == ASGARD), ctx.games[ASGARD])}
    pin = read_pinned(*asgard.calendar.MANIFEST)['receipts'][asgard.calendar.SUMMER]
    editions = read_pinned(asgard.calendar.CACHE/asgard.calendar.SUMMER, pin)['editions']
    bound, evidence = {}, {}
    for sid, ids in GROUPS.items():
        lid = LEAGUES[sid]
        group, = [g for g in editions[lid]['observedGroups'] if g['seriesId'] == sid]
        require(group['mapIds'] == ids, 'Different Spectral group')
        teams, end = None, 0
        for k in ids:
            row = maps['m'+k]
            lead = (lid, sid, group['dateFrom'], group['dateThrough'])
            require(k in od or leads[k] == lead, 'Different lead')
            item = spectral.project(k, {f:v for f,v in row.items() if f not in (
                'league','radiantTeamId','direTeamId','clusterId','replaySalt')}, lead, at)
            pair = corroborate(k, item, prior[k], row, od.get(k))
            old = times[k] if k in od else drafts[k]
            require((teams is None or teams == pair) and int(item['startedAtUs']) > end
                    and all(item[f] == old[f] for f in ('parsedDateTime','statsDateTime')),
                    'Team, order or processing drift')
            teams, end = pair, int(item['completedAtUs'])
            bound[k] = item
        evidence[sid] = dict(leagueId=lid, mapIds=ids, teamIds=teams, openDotaTier='excluded',
                             explorerIds=[k for k in ids if k in od], stratzTier=None)
    locator = read_pinned(asgard.WORK/'locations.json', asgard.LOCATIONS)
    original, = [r for r in json.loads(locator['body'])['rows'] if r['match_id'] == ASGARD]
    require(all(od[ASGARD][k] == original[k] for k in original), 'Changed replay locator')
    target = ctx.history['8927232410']
    cutoff = int(ctx.history['8927177084']['startedAtUs'])
    for k, kind in ((ASGARD, 'radiantAlly'), (LUNAR, 'direAlly')):
        item = bound[k]
        require(lunar.sources_for(target, kind, {k:item}, cutoff-96*lunar.HOUR, cutoff) == [k],
                'Pair or common cutoff changed')
        evidence[item['seriesId']].update(historyId=k, targetSide=kind, isPro=None,
            pairs=spectral.shared_pairs(item, target, kind), build=versions.get(k),
            replayHeaderVerified=k in archive['checkedBuilds'], replayLocatorAvailable=k in od,
            parsedDateTime=item['parsedDateTime'], statsDateTime=item['statsDateTime'])
    require(versions[ASGARD] == versions[target['matchId']] == '6882' and LUNAR not in versions,
            'Reassess server builds')
    return dict(groups=evidence, targetSeriesId='1127050', targetMapId=target['matchId'],
                cutoffAtUs=str(cutoff), explorerAt=od_at, stratzAt=at, locatorScope=locator_scope())


def attachment(pack, name):
    item, = [f for f in pack['files'] if f['name'] == name]
    data = base64.b64decode(item['bytesBase64'], validate=True)
    require(digest(data) == item['sha256'], 'Changed packet attachment')
    return data


def eligible(draft, tier):
    return draft['isPro'] is True and tier in ('professional', 'premium')


def quarantine(rows, disputed):
    """Never split a series or rewrite inputs after withdrawing an earlier map."""
    require(len({r['matchId'] for r in rows}) == len(rows) and all(r['seriesKey'] and r['historyIds']
            for r in rows), 'Invalid frozen calibration table')
    affected = {r['seriesKey'] for r in rows if disputed.intersection(r['historyIds'])}
    return [r for r in rows if r['seriesKey'] not in affected]


def effective_calibration():
    """Entry point for subsequent H3 additions. Keep the 46-row snapshot for reproduction only."""
    audit = read_pinned(EVIDENCE/'s3-04-h3-1win-pair-proof.json', REPORT_SHA)
    old = read_pinned(EVIDENCE/'s3-04-h3-1win-calibration.json', win.REPORT_SHA)
    active = read_pinned(*win.PARENT)
    require(audit['inputs']['parent'] == win.REPORT_SHA and audit['effectiveInputSha256'] == win.PARENT[1]
            and quarantine(old['rows'], set(audit['heldHistoryIds'])) == active['rows']
            and audit['verifiedCommon'] == active['verifiedCommon'], 'Wrong H3 calibration revision')
    return active


def audit_inputs(ctx, times, versions):
    exposure = read_pinned(*win.RECEIPT)
    source = ctx.baseline
    original = read_pinned(*win.PARENT)
    require(fingerprint(source) == win.REPORT_SHA and source['inputs']['parent'] == win.PARENT[1],
            'Unknown calibration input')
    held, impact = set(), {}
    for sid, ids in win.TARGETS.items():
        pin = exposure['snapshot']['inputs']['pc2_'+sid]
        pack = read_pinned(asgard.calendar.PEER/(pin+'.json'), pin)
        _, context = win.packet(asgard.calendar.PEER, sid, pin)
        clocks = win.donors_for(context, exposure, win.CUTOFFS[sid])
        script = attachment(pack, 'context.py')
        bindings = source['series'][sid]
        require(clocks == bindings['historyEvidence'] and b'isPro=True' in script,
                'Reassess source of professional status')
        clean = []
        for k in bindings['historyIds']:
            d, g = context['donors'][k], ctx.games[k]
            lid = clocks[k]['leagueId']
            require(g['league'] == lid and g['series'] == d['seriesId'] and d['isPro'] is True
                    and d['startedAtUs'] == str(g['start']*10**6), 'Unbound donor')
            if not eligible(d, ctx.leagues[lid]['tier']):
                held.add(k)
            else:
                clean.append(d)
                require(k not in versions or versions[k] == win.BUILD, 'Conflicting donor build')
                versions[k] = win.BUILD
                times[k] = clocks[k]
        impact[sid] = dict(packetSha256=pin, contextScriptSha256=digest(script), maps={})
        for item, mid in zip(context['targets'], ids, strict=True):
            target = ctx.history[mid]
            frozen, = [row for row in source['rows'] if row['matchId'] == mid]
            heroes = [p['heroId'] for p in sorted(target['players'],key=lambda p:p['slot'])]
            require(item['mapId'] == mid and heroes == item['heroIdsInNativeSlotOrder']
                    and frozen['historyIds'] == item['donorIds'] == bindings['historyIds']
                    and coverage([context['donors'][k] for k in item['donorIds']], target) == item['coverage'],
                    'Original pair coverage differs')
            impact[sid]['maps'][mid] = coverage(clean, target)
        if sid == '1127063':
            pack_clocks = json.loads(attachment(pack, 'stratz-candidate-clocks.json'))
            for v in spectral.body(pack_clocks)['data'].values():
                k = str(v['id'])
                if k in ctx.history:
                    bind_clock(ctx.history[k], v, pack_clocks['fetchedAt'], times)
    keep = quarantine(source['rows'], held)
    require(held == set(ctx.donors) and keep == original['rows'] and len(keep) == 42
            and len({r['seriesKey'] for r in keep}) == 21, 'Review whole-series disposition')
    return dict(heldHistoryIds=sorted(held), affectedSeries=impact, originalCommon=source['verifiedCommon'],
                verifiedCommon=original['verifiedCommon'], effectiveInputSha256=win.PARENT[1],
                remainingMaps=source['minimumMaps'] - len(keep))


def bind_clock(m, v, fetched, times):
    k = m['matchId']
    require(all(type(v[f]) is int and v[f] > 0 for f in CLOCK_FIELDS.split()) and str(v['id']) == k
            and str(v['leagueId']) == m['leagueId'] and str(v['seriesId']) == m['seriesId']
            and v['startDateTime']*10**6 == int(m['startedAtUs']) and v['gameVersionId'] == 189
            and (v['startDateTime']+v['durationSeconds'])*10**6 == int(m['completedAtUs']),
            'Different candidate map')
    clock = {f:v[f] for f in ('parsedDateTime','statsDateTime')}
    require(all(int(m['completedAtUs']) <= t*10**6 <= micros(fetched)
                and (k not in times or times[k][f] == t) for f,t in clock.items()), 'Clock conflict')
    times[k] = dict(**clock, fetchedAt=fetched)


def add_clocks(name, ids, history, times, lower):
    r = receipt(name)
    query = 'query H3PairClocks { ' + ' '.join(f'm{k}:match(id:{k}) {{ {CLOCK_FIELDS} }}' for k in ids) + ' }'
    data = check_graph(r, query, ['m'+k for k in ids], lower)
    for k in ids:
        row = data['m'+k]
        require(set(row) == set(CLOCK_FIELDS.split()), 'Unexpected field')
        bind_clock(history[k], row, r['fetchedAt'], times)
    return micros(r['fetchedAt'])


def alternatives(ctx, times, versions, provider, start, lower):
    """Check the existing 96-hour pro archive outside all calibration and reserved groups."""
    splits = win.protected_splits(provider, load_sources(), {m['leagueId'] for m in ctx.history.values()})
    splits['calibration'] = ({r['matchId'] for r in ctx.baseline['rows']}, {r['seriesKey'] for r in ctx.baseline['rows']})
    pools, missing, matches = {}, set(), {}
    for sid, ids in win.TARGETS.items():
        cutoff = win.CUTOFFS[sid]
        pools[sid], matches[sid] = [], {}
        for k,m in ctx.history.items():
            series = m['seriesId']
            if (series == sid or not eligible(m, ctx.leagues[m['leagueId']]['tier'])
                    or not max(start, cutoff-96*lunar.HOUR) <= int(m['startedAtUs']) < int(m['completedAtUs']) < cutoff):
                continue
            siblings = [i for i,g in ctx.games.items() if g['series'] == series]
            if win.memberships(splits, series, siblings):
                continue
            pools[sid].append(k)
            if versions.get(k, win.BUILD) != win.BUILD:
                continue
            for mid in ids:
                for kind,n in lunar.pair_coverage([m],ctx.history[mid]).items():
                    if n:
                        matches[sid].setdefault((mid,kind), []).append(k)
                        if k not in times:
                            missing.add(k)
    require(len(missing) == 18, 'Recheck saved clock scope')
    for i in range(2):
        ids = sorted(missing)[9*i:9*i+9]
        lower = add_clocks('clocks-'+str(i+1), ids, ctx.history, times, lower)
    # Separate diagnostic only. Never feed an excluded target back into the frozen table.
    earlier = win.TARGETS['1127063']
    win.check_protected_groups(provider, read_pinned(*win.PARENT), load_sources(), win.TARGETS)
    add_clocks('earlier', earlier, ctx.history, times, lower)
    cross = {}
    for k in earlier:
        cutoff = win.CUTOFFS['1127136']
        require(int(ctx.history[k]['completedAtUs']) < cutoff, 'Overlapping series')
        cross[k] = dict(timely=processed_before(times[k],cutoff), statsDateTime=times[k]['statsDateTime'],
                        parsedDateTime=times[k]['parsedDateTime'],
                        direAlly=lunar.pair_coverage([ctx.history[k]],ctx.history['8927786392'])['direAlly'])
    result = {}
    for sid, ids in win.TARGETS.items():
        cutoff = win.CUTOFFS[sid]
        checks = []
        for mid in ids:
            for kind in ('radiantAlly','direAlly','opposing'):
                candidates = matches[sid].get((mid,kind), [])
                timely = sorted(k for k in candidates if processed_before(times[k],cutoff))
                checks.append(dict(mapId=mid, kind=kind, compatibleOrUnknown=len(candidates),
                                   lateIds=sorted(set(candidates)-set(timely)), timelyIds=timely,
                                   verifiedBuildIds=[k for k in timely if versions.get(k) == win.BUILD]))
        result[sid] = dict(earlierMaps=len(pools[sid]), checks=checks, cutoffAtUs=str(cutoff),
                           blockedEvenIfBuildsMatch=any(not g['timelyIds'] for g in checks))
    return dict(searchFromUs=str(start), lookbackHours=96, excludesAllCalibrationSeries=True,
                groups=result, newClockIds=sorted(missing), earlierSeriesDiagnostic=cross,
                clocks={k:{field:times[k][field] for field in ('parsedDateTime','statsDateTime','fetchedAt')}
                        for k in sorted({k for series in matches.values() for ids in series.values() for k in ids})})


def build(provider=Path('../dotaanalitic/.tools')):
    snapshot, lower = registry()
    previous = read_pinned(EVIDENCE/'s3-04-h3-1win-lunar.json', lunar.REPORT_SHA)
    require(all(lunar.exposed(snapshot['inventory'], sid, ids) for sid, ids in win.TARGETS.items()),
            'Check previous exposure before reassessing calibration series')
    rolling_report, archive, ctx, times, versions = rolling.reconstruct(provider)
    require(fingerprint(rolling_report) == rolling.REPORT_SHA and fingerprint(archive) == asgard.REPORT_SHA,
            'Changed 1win history')
    leads, groups, _ = spectral.inventory(rolling_report, ctx, snapshot['inventory'], provider)
    win.check_protected_groups(provider, ctx.baseline, load_sources(), GROUPS)
    first = spectral.check_absence(sorted(leads),micros(read_pinned(spectral.WORK/'guard.json',spectral.GUARD)['observedAt']))
    drafts, _ = spectral.drafts(leads, groups, ctx.games, first)
    evidence = check_groups(ctx, archive, leads, drafts, versions, times, lower)
    decision = audit_inputs(ctx, times, versions)
    start = int(previous['search']['windows']['extended']['6882']['fromUs'])
    search = alternatives(ctx, times, versions, provider, start, micros(evidence['stratzAt']))
    return dict(format='h3-1win-pair-proof-v1', scope='development_history_provenance_review',
                inputs=dict(receipts=PINS, parent=win.REPORT_SHA, lunar=lunar.REPORT_SHA, rolling=rolling.REPORT_SHA,
                            asgard=asgard.REPORT_SHA, exposure=win.RECEIPT[1]),
                observedAt=snapshot['observedAt'], revisions=len(snapshot['revisions']),
                review=evidence, alternatives=search, **decision, minimumMaps=ctx.baseline['minimumMaps'],
                frozenCalibrationChanged=False, calibrationMapsAdded=0, exposureChanged=False,
                queueChanged=False, targetOutcomesIncluded=False, scoringPerformed=False,
                trainingPerformed=False, independentEvaluation=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(remainingMaps=result['remainingMaps'], sha256=REPORT_SHA)))
