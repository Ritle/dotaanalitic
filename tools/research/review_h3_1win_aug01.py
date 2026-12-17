"""Audit two August 1 BO2s without bracket nodes. No fitting, scoring or export of outcomes."""
import argparse
from collections import Counter
import json
from pathlib import Path
import subprocess

from audit_h3_expansion import digest, index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_1127423 import metadata
from review_h3_birmingham_build import pair_coverage
from review_h3_late_pilot_builds import read_pinned
import review_h3_1win_1126732 as previous
import review_h3_1win_1127656 as prior
import review_h3_1win_calibration as win
import review_h3_1win_clock_screen as clocks
import review_h3_calendar_coverage as calendar

WORK = Path('.tools/h3-1win-aug01')
GUARD = 'f78a1c286402ac1bc8b77a0b0ebbf814174b68b273af638b4fa6194da3d8bdb4'
EXTRA = '52451a558803a8fb389ae609d6ac7780bc506904376eed74b93d5f3b91c1b788'
PROCESSING = 'f6d989f80d6870483f370dfa2615c645f8a3d95ed6fb0e08118739aa1f4350c3'
SECOND = '10607d909f375534cac00f080429efb40c1118e632a18edf4deefe95189afeec'
SELECTED = '2026-12-17T21:10:30Z'
BRIDGE = Path('tools/research/recover-h3-1win-aug01-h2.mjs')
FIRST, LAST = '1126442', '1126597'
HOURS = 96
LOOKBACK = HOURS * 3600
GROUPS = {FIRST:['8924128664','8924259109'], LAST:['8924695153','8924770688']}
REPORT_SHA = '5bfe94e957bc5d03098995a4c1e6fbcc18c81d915be195f5b93efbd39cab21e5'


def query(ids):
    require(len(ids) == len(set(ids)) == 8 and all(calendar.positive(k) for k in ids), 'Invalid supplement IDs')
    return f"""SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier,
array_agg(p.player_slot ORDER BY p.player_slot) AS slots,array_agg(p.hero_id ORDER BY p.player_slot) AS heroes,
(count(*) over())::int AS total
FROM matches m JOIN leagues l ON l.leagueid=m.leagueid LEFT JOIN player_matches p ON p.match_id=m.match_id
WHERE m.match_id IN ({','.join(sorted(ids))}) AND m.start_time+m.duration<1785613575
AND m.lobby_type=1 AND m.game_mode=2 AND m.leagueid IN (19944,20026) AND m.series_id>0
GROUP BY m.match_id,m.series_id,m.leagueid,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier
ORDER BY m.start_time,m.match_id LIMIT 9"""


def bounds(games, sid, ids):
    """Treat the series as one unit. Never use its first map in its second map's history."""
    require(len(ids) == len(set(ids)) == 2 and {k for k,g in games.items() if g['series'] == sid} == set(ids),
            'Incomplete or ambiguous BO2')
    a, b = [games[k] for k in ids]
    require(all(g['league'] == win.LEAGUE and g['seriesType'] == 3 and (g['lobby'], g['mode']) == (1, 2)
                for g in (a, b)) and a['start'] < a['end'] < b['start'] < b['end'], 'Wrong BO2 format or order')
    return a['start']


def earlier(games, pool, sid, cutoff, lower):
    return {k:m for k,m in pool.items() if games[k]['series'] != sid
            and lower <= games[k]['start'] < games[k]['end'] < cutoff}


def supplementary(page, expected, games, leagues):
    rows = calendar.explorer_rows(page, query(expected))
    require(len(rows) == len(expected) and {r['match_id'] for r in rows} == set(expected),
            'Missing or duplicate supplementary match')
    pro, other = {}, {}
    for row in rows:
        k, league, heroes = row['match_id'], row['leagueid'], row['heroes']
        g = games[k]
        require(league == g['league'] and league in ('19944', '20026') and row['series_id'] == g['series']
                and row['tier'] == leagues[league]['tier'] and (row['lobby_type'],row['game_mode']) == (1, 2)
                and row['start_time'] == g['start'] and row['start_time']+row['duration'] == g['end']
                and row['slots'] == SLOTS and len(heroes) == len(set(heroes)) == 10
                and all(type(h) is int and h > 0 for h in heroes), 'Changed supplementary draft')
        professional = row['tier'] in ('professional','premium')
        require(professional == (league == '19944'), 'Recheck supplementary tier')
        record = dict(matchId=k, seriesId=g['series'], leagueId=league, isPro=True if professional else None,
                      startedAtUs=str(g['start']*10**6), completedAtUs=str(g['end']*10**6),
                      players=[dict(slot=s,heroId=h) for s,h in zip(SLOTS,heroes,strict=True)])
        (pro if professional else other)[k] = record
    return pro, other


def archive_pool(games, leagues, sources, known, since):
    """Asgard has a provider exclusion. Only previously verified individual receipts can enter history."""
    archive = prior.checked_page(prior.receipt('prior-96h.json'))
    pool = previous.history_pool(leagues, games, index(sources['history']['maps']), archive,
                                 read_pinned(previous.WORK / 'earlier.json', previous.EARLIER))
    times = previous.earlier_clocks(pool)
    lookup = read_pinned(clocks.WORK / 'lookup-all.json', clocks.LOOKUP)
    item, = [v for v in lookup['extra'] if v['name'] == 'h3-pc2-asgard-aug02-03-r1.json']
    cross = previous.peer(item['sha256'])
    require(cross['format'] == item['reportFormat'] and micros(item['publishedAt']) <= micros(SELECTED),
            'Unexpected cross-event report')
    for k, row in cross['lateClockEvidence'].items():
        if k in pool:
            clocks.add_clock(times, pool, k, row, 'pc2_cross_event', item['publishedAt'])

    lower = bounds(games, FIRST, GROUPS[FIRST]) - LOOKBACK
    upper = bounds(games, LAST, GROUPS[LAST])
    expected = {k for k,g in games.items() if lower <= g['start'] < g['end'] < upper
                and (g['lobby'],g['mode']) == (1,2) and (leagues[g['league']]['tier'] in ('professional','premium')
                or (g['league'] == '20026' and g['start'] >= since))}
    exposure = read_pinned(*win.RECEIPT)
    packet = exposure['snapshot']['inputs']['pc2_1127063']
    _, full = win.packet(calendar.PEER, '1127063', packet)
    proof = win.donors_for(full, exposure, win.CUTOFFS['1127063'])
    verified, builds = [], {}
    for k in sorted(expected.intersection(proof)):
        m = full['donors'][k]
        require(calendar.exposed(known, m['seriesId'], [k]) and m['isPro'] is True, 'Unverified donor')
        draft = {key:m[key] for key in ('matchId','seriesId','isPro','startedAtUs','completedAtUs')}
        draft['leagueId'] = proof[k]['leagueId']
        draft['players'] = sorted([dict(slot=p['slot'],heroId=p['heroId']) for p in m['players']],
                                  key=lambda p:p['slot'])
        require(pool.setdefault(k, draft) == draft, 'Conflicting cross-event history')
        if draft['leagueId'] == '20026':
            verified.append(k)
        clocks.add_clock(times, pool, k, proof[k], 'pc2_verified_6882', SELECTED)
        builds[k] = win.BUILD

    page = read_pinned(WORK / 'earlier.json', EXTRA)
    pro, other = supplementary(page, expected-pool.keys(), games, leagues)
    pool.update(pro)
    for k in expected-other.keys():
        previous.validate_game(k, pool[k], games[k])
    return pool, other, times, builds, dict(verifiedAsgard=verified, unverifiedAsgard=sorted(other),
        extraProDrafts=sorted(pro), fetchedAt=page['fetchedAt'], pc2Packet=packet, crossEvent=item['sha256'])

def raw_targets(bracket, sid, ids, games, targets):
    """The native list and the existence of a bracket node are different checks."""
    info, = [r for r in bracket['series_infos'] if str(r['series_id']) == sid]
    cutoff = bounds(games, sid, ids)
    membership = prior.source_membership(bracket, ids, sid, check_score=True)
    teams = {str(info['team_id_1']), str(info['team_id_2'])}
    require(str(bracket['info']['league_id']) == win.LEAGUE and info['series_type'] == 3
            and info['match_ids'] == ids and info['start_time'] == cutoff and len(teams) == 2
            and membership['status'] == 'ambiguous_or_missing_bracket_node', 'Changed Valve group')
    for k in ids:
        previous.validate_game(k, targets[k], games[k])
    return teams


def validate_protocol(obs, target, row, teams):
    mid, source, raw = target['matchId'], obs['source'], obs['rawBody']
    g = json.loads(raw)
    require(source['provider'] == 'opendota' and source['endpoint'] == '/matches/'+mid
            and digest(raw.encode()) == source['payloadSha256']
            and int(target['completedAtUs']) <= micros(source['fetchedAt']) <= micros(SELECTED)
            and str(g['match_id']) == mid and str(g['series_id']) == target['seriesId']
            and g['series_type'] == 3 and str(g['leagueid']) == win.LEAGUE
            and g['lobby_type'] == 1 and g['game_mode'] == 2 and type(g['radiant_win']) is bool
            and g['start_time'] == row['start_time'] and g['duration'] == row['duration'] > 0
            and {row['radiant'],row['dire']} == teams
            and all(str(g[side+'_team_id']) == row[side] for side in ('radiant','dire')),
            'Unbound or incomplete protocol')
    members = previous.bind_accounts(row, target)
    actual = [dict(slot=p['player_slot'], accountId=str(p['account_id']), heroId=p['hero_id'])
              for p in sorted(g['players'],key=lambda p:p['player_slot'])]
    require(actual == members, 'Native player or hero changed')
    return members


def replay(provider, sources, teams, targets):
    ids = GROUPS[LAST]
    h2 = index(sources['h2']['rows'])
    require(not set(ids).intersection(h2), 'Already in R2')
    account_archive = read_pinned(provider / 'bo3-fresh-final/readback-s3-09-bo3-fresh-history-sources.json',
                                  prior.EXPLORER)
    rows = {}
    for page in account_archive['explorer'].values():
        require(digest(page['body'].encode()) == page['sha256'] and micros(page['fetchedAt']) <= micros(SELECTED)
                and 'm.lobby_type=1' in page['query'] and 'm.radiant_win IS NOT NULL' in page['query'],
                'Changed account archive')
        for r in json.loads(page['body'])['rows']:
            if {r['radiant'],r['dire']} == teams or r['id'] in ids:
                require(r['id'] not in rows, 'Duplicate team receipt')
                rows[r['id']] = r
    anchors = previous.bind_teams(rows, h2, teams)
    inputs, lineup, observed = [], None, {}
    for mid in ids:
        obs = prior.receipt('od-'+mid+'.json') if mid == ids[0] else read_pinned(WORK/('od-'+mid+'.json'), SECOND)
        row = rows[mid]
        members = validate_protocol(obs, targets[mid], row, teams)
        now = {(row['radiant' if p['slot'] < 128 else 'dire'],p['accountId']) for p in members}
        require(lineup is None or lineup == now, 'Unexpected roster change')
        lineup = now
        inputs.append(dict(matchId=mid, seriesId=LAST, startedAtUs=targets[mid]['startedAtUs'],
                           teamASide=win.anchored_side(anchors, row['radiant'], row['dire']),
                           members=members, receipt=obs['source']['payloadSha256']))
        observed[mid] = obs['source']['fetchedAt']
    result = subprocess.run(['node',str(BRIDGE),str(provider.parent)],
                            input=canonical(dict(selectedAt=SELECTED,targets=inputs)), check=True,
                            stdout=subprocess.PIPE,timeout=120)
    report = json.loads(result.stdout)
    require(set(report['rows']) == set(ids) and report['cutoffAtUs'] == targets[ids[0]]['startedAtUs'],
            'Partial H2 or wrong cutoff')
    # Only the first replay has a verified build. It cannot certify the second.
    _, build, _ = prior.observed(ids[0], rows[ids[0]], targets, targets=[], selected=SELECTED)
    require(build == win.BUILD, 'First replay differs')
    return dict(h2=report, protocolFetchedAt=observed, verifiedBuilds={ids[0]:build},
                completion='two_completed_native_protocols', basis='retrospective_actual_lineups')


def check_pairs(games, sid, pool, other, since, times, builds):
    ids = GROUPS[sid]
    targets = {k:pool[k] for k in ids}
    cutoff = bounds(games, sid, ids)
    history = earlier(games, pool, sid, cutoff, cutoff-LOOKBACK)
    recent = earlier(games, history, sid, cutoff, since)
    outside = earlier(games, other, sid, cutoff, since)
    require(not pool.keys() & other.keys() and all(m['isPro'] is True for m in history.values())
            and all(m['isPro'] is None for m in outside.values()), 'Invalid professional boundary')
    check = clocks.screen({**recent, **targets}, sid, ids, times, builds,
                          best_of=2, require_build=True, include_gaps=True)
    gaps = []
    for gap in check['gaps']:
        if gap['unverified']:
            continue
        mid, kind = gap['mapId'], gap['kind']
        def matches(rows):
            return sorted(k for k,m in rows.items() if pair_coverage([m], targets[mid])[kind])
        gaps.append(dict(**gap, olderMatches=matches({k:m for k,m in history.items() if k not in recent}),
                         unconfirmedAlternatives=matches(outside)))
    return dict(mapIds=ids, cutoffAtUs=str(cutoff*10**6), historyMaps=len(history),
                historyLeagues=Counter(m['leagueId'] for m in history.values()),
                recentMaps=len(recent), recentMatches=previous.pair_counts(recent, targets),
                allMatches=previous.pair_counts(history, targets), gaps=gaps,
                valveNodeVerified=False, earlierAlternativesRuledOut=False)

def build(provider=Path('../dotaanalitic/.tools')):
    guard = read_pinned(WORK/'guard.json', GUARD)
    last = read_pinned(previous.WORK/'guard.json', previous.GUARD)
    parent = read_pinned(EVIDENCE/'s3-04-h3-1win-1126732.json', previous.REPORT_SHA)
    baseline = read_pinned(EVIDENCE/'s3-04-h3-1win-calibration.json', win.REPORT_SHA)
    calendar_report = read_pinned(EVIDENCE/'s3-04-h3-calendar-coverage.json', calendar.REPORT_SHA)
    known = guard['inventory']
    require(known == last['inventory'] and guard['revisions'] == last['revisions']
            and micros(last['observedAt']) <= micros(guard['observedAt']) <= micros(SELECTED)
            and baseline['verifiedCommon'] == parent['verifiedCommon'], 'Changed registry or calibration')
    for sid, ids in GROUPS.items():
        proposal = calendar_report['other1win'][sid]
        require(proposal['status'] == 'missing_node' and proposal['mapIds'] == proposal['missingFromH2'] == ids
                and calendar.exposed(known, sid, ids), 'Unregistered or changed BO2')
    sources = load_sources()
    win.check_protected_groups(provider, baseline, sources, GROUPS)
    page = read_pinned(calendar.WORK/'calendar.json', calendar.PAGE_SHA)
    leagues, games = calendar.calendar(calendar.explorer_rows(page, calendar.query()))
    hint = previous.peer(previous.HINT)
    since = micros(hint['extendedSearchFromUtc']) // 10**6
    require(hint['workingBuild'] == win.BUILD and since < games[GROUPS[FIRST][0]]['start'], 'Wrong search window')
    pool, other, times, builds, receipts = archive_pool(games, leagues, sources, known, since)
    bracket = read_pinned(Path('.tools/h3-1win-20009')/win.BRACKET[0], win.BRACKET[1])
    teams = {sid:raw_targets(bracket, sid, ids, games, pool) for sid,ids in GROUPS.items()}
    plan = {s:check_pairs(games, s, pool, other, since, times, builds) for s in GROUPS}
    require(plan[FIRST]['recentMatches'][GROUPS[FIRST][1]]['radiantAlly'] == 0
            and all(n > 0 for row in plan[LAST]['recentMatches'].values() for n in row.values()),
            'Changed draft-only coverage')
    recovery = replay(provider, sources, teams[LAST], pool)
    builds.update(recovery['verifiedBuilds'])

    # Probe only the two remaining Dire witnesses, including one unconfirmed Asgard alternative.
    proc = read_pinned(WORK/'processing.json', PROCESSING)
    mids = ['8922959800', '8924259109']
    require(not times.keys() & set(mids) and micros(guard['observedAt']) <= micros(receipts['fetchedAt'])
            <= micros(proc['fetchedAt']) <= micros(SELECTED), 'Stale or duplicate metadata')
    extras = {**pool, **other}
    require(all(games[k]['end'] < games[GROUPS[LAST][0]]['start'] for k in mids),
            'Processing check after series start')
    win.check_protected_groups(provider, baseline, sources, {'1126163':['8922869746','8922959800']})
    for k,row in metadata(proc, mids, extras, selected=SELECTED).items():
        clocks.add_clock(times, extras, k, dict(row,fetchedAt=proc['fetchedAt']), 'pc1_aug01', SELECTED)
    series = {s:check_pairs(games,s,pool,other,since,times,builds) for s in GROUPS}
    series[FIRST].update(completion='not_requested_draft_gap', h2=None)
    series[LAST].update(recovery)
    gaps = [g for row in series.values() for g in row['gaps']]
    require([(g['mapId'], g['kind'], g['status']) for g in gaps] == [
        ('8924259109','radiantAlly','draft_gap'), ('8924695153','direAlly','processing_gap'),
        ('8924770688','direAlly','processing_gap')], 'Reassess pair evidence')
    require(all(any(not g['unconfirmedAlternatives'] for g in row['gaps']) for row in series.values()),
            'Unconfirmed drafts could resolve every gap')
    witnesses = {k for g in gaps for k in g['late']}
    require(hint['observedOtherBuilds']['8922869746'] == '6878'
            and '8922959800' in other and '8922959800' not in builds, 'Recheck outside alternatives')
    return dict(format='h3-1win-aug01-readiness-v1', scope='retrospective_development_reconstruction',
                status='both_series_deferred', selectedAt=SELECTED, exposureObservedAt=guard['observedAt'],
                lookbackHours=HOURS, planningFromUtc=hint['extendedSearchFromUtc'], planningBuild=hint['workingBuild'],
                asgardWindow='planning_only', receipts=receipts, series=series,
                lateClocks={k:times[k] for k in sorted(witnesses)},
                unverifiedAsgardBuilds={'8922869746':'6878', '8922959800':None},
                unconfirmedAlternativeClock=times['8922959800'],
                inputs=dict(parent=previous.REPORT_SHA, calendar=calendar.REPORT_SHA,
                            calibration=win.REPORT_SHA, calendarPage=calendar.PAGE_SHA, bracket=win.BRACKET[1],
                            guard=GUARD, planningHint=previous.HINT, extra=EXTRA, processing=PROCESSING,
                            firstProtocol=prior.FILES['od-8924695153.json'], secondProtocol=SECOND,
                            firstHeader=prior.FILES['valve-8924695153.json'], exposure=win.RECEIPT[1],
                            bridge=digest(BRIDGE.read_text(encoding='utf-8').encode())),
                verifiedCommon=parent['verifiedCommon'], remainingMaps=parent['remainingMaps'], calibrationMapsAdded=0,
                frozenH2Changed=False, scoringPerformed=False, trainingPerformed=False,
                independentEvaluation=False, targetOutcomesIncluded=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(status=result['status'], sha256=REPORT_SHA)))
