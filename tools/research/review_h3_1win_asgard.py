"""Recheck the eight deferred 1win groups with individually verified Asgard history."""
import argparse
from collections import Counter
from dataclasses import dataclass
import json
from pathlib import Path
import re

from audit_h3_expansion import digest, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_birmingham_build import pair_coverage
from review_h3_ewc_clocks import processed_before
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned
import review_h3_1win_1126732 as bo2
import review_h3_1win_1127423 as recent
import review_h3_1win_1127656 as prior
import review_h3_1win_aug01 as aug
import review_h3_1win_calibration as win
import review_h3_1win_clock_screen as clocks
import review_h3_calendar_coverage as calendar

WORK = Path('.tools/h3-1win-asgard')
GUARD = 'd3acd03ae4406d2997f5b53f5647aca7d540bb5aced3da57e3913deddfd3f7b4'
DRAFTS = '7e0597c55cba949a86244d43e7750fbfc6ddb9b181b7198efd0ef3a72b60dfa1'
PROCESSING = '969ab6ef62fdd38a855cdd385eb0f7d43c916b50afc8b3ced4b85835d70b2afb'
LOCATIONS = 'a534a282d7ef64cb1d3e1758e68def00e7e7ba99a5aa3482469402e2587629d6'
HEADERS = {
    '8922959800':'46a284b42cddf4c21a8f7849f292ede48ed37a2c7d2652f5252530c54067ce14',
    '8926229092':'a019c29b2ec69f4c57d98a81a02a4ae2212ef6f3ba2398ff4a850cb887644e3a',
    '8927954062':'987d59ca17b4df258f7907d9eea237e53392a7c4c76842b06438d1b1b922afd2',
    '8928712123':'7afa1daa6a3a71a1b3af99ddb31de85fd33caf4e7b7680ad36422422d9257a6a',
}
CHECKS = ['8923704450','8923992322','8926229092','8927498979','8927954062']
LEAGUE = '20026'
SELECTED = '2026-12-17T21:24:00Z'
REPORT_SHA = 'b7b284ed57b8d011e53467bb9d2a20b86bbc26d86e26300a0b09828d463c8d00'


def query(ids):
    require(len(ids) == len(set(ids)) == 7 and all(calendar.positive(k) for k in ids), 'Invalid draft inventory')
    return f"""SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier,
array_agg(p.player_slot ORDER BY p.player_slot) AS slots,array_agg(p.hero_id ORDER BY p.player_slot) AS heroes,
(count(*) over())::int AS total
FROM matches m JOIN leagues l ON l.leagueid=m.leagueid LEFT JOIN player_matches p ON p.match_id=m.match_id
WHERE m.match_id IN ({','.join(sorted(ids))}) AND m.start_time+m.duration<1785935752
AND m.lobby_type=1 AND m.game_mode=2 AND m.leagueid=20026 AND m.series_id>0
GROUP BY m.match_id,m.series_id,m.leagueid,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier
ORDER BY m.start_time,m.match_id LIMIT 8"""


def unconfirmed(row, game):
    """Observe slots only. A complete draft alone gives no professional status."""
    heroes = row['heroes']
    require(row['leagueid'] == game['league'] == LEAGUE and row['tier'] == 'excluded'
            and row['series_id'] == game['series'] and calendar.positive(game['series'])
            and (row['lobby_type'],row['game_mode']) == (game['lobby'],game['mode']) == (1,2)
            and row['start_time'] == game['start'] and row['start_time'] + row['duration'] == game['end']
            and row['slots'] == SLOTS and len(set(heroes)) == len(heroes) == 10
            and all(type(h) is int and h > 0 for h in heroes), 'Changed Asgard draft')
    return dict(matchId=row['match_id'],seriesId=game['series'],leagueId=LEAGUE,isPro=None,
                startedAtUs=str(game['start']*10**6),completedAtUs=str(game['end']*10**6),
                players=[dict(slot=k,heroId=h) for k,h in zip(SLOTS,heroes,strict=True)])


def check_partition(expected, verified, other, conflicts, known):
    require(not verified.keys() & other.keys() and verified.keys() | other.keys() == set(expected)
            and set(conflicts) <= other.keys(), 'Asgard partition or series conflict')
    for mid, m in verified.items():
        clocks.check_draft(m, mid)
        require(m['leagueId'] == LEAGUE and calendar.exposed(known, m['seriesId'], [mid]),
                'Missing verified map or series registration')
    require(all(v['isPro'] is None for v in other.values()), 'Unconfirmed map promoted')


def supplement(games, expected, verified, other, peer, receipts):
    versions = {'8922869746':bo2.peer(bo2.HINT)['observedOtherBuilds']['8922869746']}
    for row in peer['targetMaps']:
        k = row['mapId']
        g = games[k]
        require(k not in other and k in expected and str(row['leagueId']) == LEAGUE
                and str(row['seriesId']) == g['series'] and micros(row['startUtc']) == g['start'] * 10**6
                and micros(row['completedUtc']) == g['end'] * 10**6 and row['prefixBytes'] == LIMIT
                and re.fullmatch('[a-f0-9]{64}', row['headerSha256']) and row['build'] == win.BUILD,
                'Unbound peer map or replay header')
        slots = sorted(row['finalHeroesBySlot'], key=lambda p:p['slot'])
        other[k] = unconfirmed(dict(match_id=k, leagueid=LEAGUE, series_id=g['series'], tier='excluded',
            lobby_type=g['lobby'], game_mode=g['mode'], start_time=g['start'], duration=g['end']-g['start'],
            slots=[p['slot'] for p in slots], heroes=[p['heroId'] for p in slots]), g)
        versions[k] = row['build']
    missing = expected - verified.keys() - other.keys()
    page = read_pinned(WORK/'drafts.json', DRAFTS)
    rows = calendar.explorer_rows(page, query(missing))
    require(len(rows) == len(missing) and {r['match_id'] for r in rows} == missing, 'Missing or duplicate Asgard draft')
    for row in rows:
        k = row['match_id']
        other[k] = unconfirmed(row, games[k])
    receipts.update(supplement=sorted(missing), draftsFetchedAt=page['fetchedAt'])
    return versions


def replay_builds(pool, lower):
    loc = read_pinned(WORK/'locations.json', LOCATIONS)
    expected = ('SELECT match_id::text,series_id::text,leagueid::text,start_time,cluster,replay_salt FROM matches '
                f"WHERE match_id IN ({','.join(HEADERS)}) AND lobby_type=1 AND game_mode=2 ORDER BY match_id")
    page = json.loads(loc['body'])
    require(loc['query'] == expected and digest(loc['body'].encode()) == loc['sha256']
            and [r['match_id'] for r in page['rows']] == list(HEADERS) and page['rowCount'] == len(HEADERS)
            and lower <= micros(loc['fetchedAt']), 'Changed replay locator batch')
    builds = {}
    for r in page['rows']:
        k = r['match_id']
        m = pool[k]
        require(r['series_id'] == m['seriesId'] and r['leagueid'] == m['leagueId']
                and r['start_time'] * 10**6 == int(m['startedAtUs']) and type(r['cluster']) is int
                and type(r['replay_salt']) is int and min(r['cluster'],r['replay_salt']) > 0, 'Unbound locator')
        url = f"http://replay{r['cluster']}.valve.net/570/{k}_{r['replay_salt']}.dem.bz2"
        replay = read_pinned(WORK/f'valve-{k}.json', HEADERS[k])
        proof = captured_header(k, dict(receiptSha256=loc['sha256']), replay)
        span = re.fullmatch(rf'bytes 0-{LIMIT-1}/(\d+)', replay['contentRange'])
        require(span and int(span[1]) >= LIMIT and proof['httpStatus'] == 206 and proof['url'] == url
                and micros(loc['fetchedAt']) <= micros(proof['fetchedAt']) <= micros(SELECTED),
                'Invalid or untimely replay receipt')
        builds[k] = proof['serverBuild']
    return builds


def alternative_status(k, target, cutoff, times, builds, conflicts):
    if k in conflicts:
        return 'series_conflict'
    if builds.get(k) and builds.get(target) and builds[k] != builds[target]:
        return 'different_build'
    if k in times and not processed_before(times[k], cutoff):
        return 'late'
    return 'unverified'


def compare(sid, ids, pool, donors, other, times, builds, conflicts):
    """Hold the original draft pool fixed. Change only the verified Asgard supplement."""
    require(not (pool.keys() & donors.keys() or (pool.keys() | donors.keys()) & other.keys())
            and all(m['isPro'] is None for m in other.values()), 'Invalid supplement boundary')
    cutoff = int(pool[ids[0]]['startedAtUs'])
    for k,m in donors.items():
        clocks.check_draft(m, k)
        require(k in times and builds.get(k) == win.BUILD and times[k].get('fetchedAt') is not None,
                'Incomplete donor evidence')
    eligible = {k:m for k,m in donors.items() if m['seriesId'] != sid and int(m['completedAtUs']) < cutoff
                and processed_before(times[k], cutoff)}
    rule = dict(best_of=2 if sid == bo2.SID else 3, include_gaps=True, require_build=True)
    before = clocks.screen(pool, sid, ids, times, builds, **rule)
    after = clocks.screen({**pool, **eligible}, sid, ids, times, builds, **rule)
    gaps, added = [], []
    for gap in after['gaps']:
        if gap['unverified']:
            continue
        target, kind = gap['mapId'], gap['kind']
        alternatives = {k:alternative_status(k,target,cutoff,times,builds,conflicts) for k,m in other.items()
                        if m['seriesId'] != sid and int(m['completedAtUs']) < cutoff
                        and pair_coverage([m],pool[target])[kind]}
        gaps.append(dict(**gap, alternatives=alternatives))
    for gap in before['gaps']:
        target, kind = gap['mapId'], gap['kind']
        matches = sorted(k for k,m in eligible.items() if pair_coverage([m], pool[target])[kind])
        compatible = [k for k in matches if builds.get(target) == builds[k]]
        pending = [k for k in matches if not builds.get(target)]
        if compatible or pending:
            added.append(dict(mapId=target,kind=kind,verified=compatible,pendingTargetBuild=pending))
    closed = sum(bool(g['verified']) for g in added)
    require(len(before['gaps']) - len(after['gaps']) == closed, 'Gap count differs from verified coverage')
    return dict(mapIds=ids, cutoffAtUs=str(cutoff), originalEarlierMaps=before['earlierMaps'],
                timelyAsgardIds=sorted(eligible), additionalMatches=added, closedRequirements=closed,
                beforeStatus=before['status'], afterStatus=after['status'], blockingGaps=gaps,
                blockedEvenWithAlternatives=any('unverified' not in g['alternatives'].values() for g in gaps))


def original_bo3(provider, known, screen):
    pool = prior.checked_page(prior.receipt('prior-96h.json'))
    archive = read_pinned(provider / 'bo3-fresh-final/readback-s3-09-bo3-fresh-history-sources.json', prior.EXPLORER)
    last = read_pinned(EVIDENCE/'s3-04-h3-1win-1127656-readiness.json', prior.REPORT_SHA)
    earlier = read_pinned(EVIDENCE/'s3-04-h3-1win-1127423-readiness.json', recent.REPORT_SHA)
    page, = [v for v in archive['explorer'].values() if v['sha256'] == last['inputs']['archivedPage']]
    for k in prior.IDS:
        row, = [r for r in json.loads(page['body'])['rows'] if r['id'] == k]
        m, build, _ = prior.observed(k,row,pool)
        require(build == last['targetBuild'] and k not in pool, 'Unexpected terminal series')
        pool[k] = m
    groups, baseline = clocks.verify_targets(provider,pool,known)
    builds = {mid:r['build'] for mid,r in last['necessaryPairGap']['matches'].items()}
    builds.update(earlier['requiredDonorBuilds'])
    for report in (earlier,last):
        builds.update(dict.fromkeys(report['mapIds'],report['targetBuild']))
    reproduced = {s:clocks.screen(pool,s,ids,screen['processing'],builds) for s,ids in groups.items()}
    require(len(groups) == 7 and reproduced == screen['series'], 'Original BO3 coverage changed')
    return pool, groups, baseline, builds


def merge_times(times, supplement):
    """An intersecting map must have the same provider clocks, even across differently scoped reports."""
    for k,row in supplement.items():
        if k in times:
            require(all(times[k][field] == row[field] for field in ('parsedDateTime','statsDateTime')),
                    'Conflicting processing dates')
            if times[k].get('fetchedAt') is not None:
                continue
        times[k] = row


def verify_new_clocks(pool, times, lower):
    capture = read_pinned(WORK/'processing.json', PROCESSING)
    require(lower <= micros(capture['fetchedAt']) <= micros(SELECTED), 'Stale processing evidence')
    latest = {}
    for k,v in recent.metadata(capture,CHECKS,pool,selected=SELECTED).items():
        clocks.add_clock(latest,pool,k,dict(v,fetchedAt=capture['fetchedAt']),'pc1_asgard',SELECTED)
    merge_times(times, latest)
    return latest


def rolling_screen(sid, ids, original, history, donors, games, leagues, times, builds):
    """Diagnostic only. Use the same 96 hours relative to each first map, including the lower bound."""
    cutoff = games[ids[0]]['start']
    lower = cutoff - aug.LOOKBACK
    expected = {k for k,g in games.items() if lower <= g['start'] < g['end'] < cutoff
                and g['series'] != sid and (g['lobby'],g['mode']) == (1,2)
                and leagues[g['league']]['tier'] in ('professional','premium')}
    pool = {k:history[k] for k in ids}
    for k in sorted(expected):
        require(k in history, 'Incomplete rolling archive')
        bo2.validate_game(k,history[k],games[k])
        pool[k] = history[k]
    timely = [k for k in original['timelyAsgardIds'] if games[k]['start'] >= lower]
    require(not set(timely) & pool.keys(), 'Repeated donor in rolling history')
    pool.update({k:donors[k] for k in timely})
    review = clocks.screen(pool,sid,ids,times,builds,best_of=2 if sid == bo2.SID else 3,
                           require_build=True,include_gaps=True)
    require(review['cutoffAtUs'] == original['cutoffAtUs']
            and review['earlierMaps'] == len(expected) + len(timely), 'Changed rolling boundary')
    return review, lower, timely


def rolling_window(sid, ids, original, history, donors, games, leagues, times, builds):
    review, lower, timely = rolling_screen(sid, ids, original, history, donors, games, leagues, times, builds)
    previous = {(g['mapId'],g['kind']) for g in original['blockingGaps']}
    return dict(fromInclusiveUs=str(lower*10**6), proDrafts=review['earlierMaps']-len(timely), timelyAsgardIds=timely,
                status=review['status'], firstGap=review['firstGap'],
                previousBlockers=[g for g in review['gaps'] if (g['mapId'],g['kind']) in previous])


def sensitivity(groups, series, pool, donors, games, leagues, times, builds):
    versions = dict(builds)
    earlier = {r['matchId']:r['serverBuild'] for r in bo2.peer(bo2.PILOT)['headers']}
    for k,version in [(k,v[0]) for k,v in bo2.ESSENCE_HEADERS.items()] + list(earlier.items()):
        if k in pool:
            require(versions.setdefault(k,version) == version, 'Conflicting older build')
    rows = {s:rolling_window(s,ids,series[s],pool,donors,games,leagues,times,versions)
            for s,ids in groups.items()}
    return dict(lookbackHours=aug.HOURS, exploratory=True, series=rows, pilot=bo2.PILOT,
                olderBuilds={k:v for k,v in versions.items() if k not in builds},
                needsMetadata=sorted(s for s,row in rows.items() if row['status'] == 'needs_metadata'))


@dataclass(frozen=True)
class RollingInputs:
    history: dict
    donors: dict
    games: dict
    leagues: dict
    times: dict
    builds: dict
    baseline: dict


def reconstruct(provider):
    """Keep the original report separate from the private inputs used for a follow-up screen."""
    guard = read_pinned(WORK/'guard.json',GUARD)
    last = read_pinned(aug.WORK/'guard.json',aug.GUARD)
    parent = read_pinned(EVIDENCE/'s3-04-h3-1win-aug01.json',aug.REPORT_SHA)
    original = read_pinned(EVIDENCE/'s3-04-h3-1win-1126732.json',bo2.REPORT_SHA)
    screen = read_pinned(EVIDENCE/'s3-04-h3-1win-clock-screen.json',clocks.REPORT_SHA)
    calendar_report = read_pinned(EVIDENCE/'s3-04-h3-calendar-coverage.json',calendar.REPORT_SHA)
    known = guard['inventory']
    require(known == last['inventory'] and guard['revisions'] == last['revisions']
            and micros(last['observedAt']) <= micros(guard['observedAt']) < micros(SELECTED),
            'Changed exposure or invalid observation')
    sources = load_sources()
    page = read_pinned(calendar.WORK/'calendar.json', calendar.PAGE_SHA)
    leagues, games = calendar.calendar(calendar.explorer_rows(page,calendar.query()))
    since = micros(original['history']['extendedSearchFromUtc'])//10**6
    pool3, groups, baseline, builds = original_bo3(provider,known,screen)
    require(baseline['verifiedCommon'] == parent['verifiedCommon'] == screen['verifiedCommon']
            and calendar.exposed(known,bo2.SID,bo2.IDS)
            and calendar_report['other1win'][bo2.SID]['mapIds'] == bo2.IDS, 'Changed target scope')
    groups[bo2.SID] = bo2.IDS
    expected = {k for k,g in games.items() if g['league'] == LEAGUE and since <= g['start'] < g['end'] < prior.CUTOFF}
    checked = {games[k]['series'] for k in expected | set(CHECKS)}
    win.check_protected_groups(provider,baseline,sources,{**groups, **{
        s:[k for k,g in games.items() if g['series'] == s] for s in checked}})
    raw, other, times, _, prior_evidence = aug.archive_pool(games,leagues,sources,known,since)
    pool2 = {k:v for k,v in raw.items() if v['leagueId'] != LEAGUE and games[k]['start'] >= since}
    pool2.update({k:pool3[k] for k in bo2.IDS})
    before = clocks.screen(pool2,bo2.SID,bo2.IDS,bo2.earlier_clocks(raw),{},best_of=2,require_build=True)
    require(before['firstGap'] == original['history']['mandatoryGap']
            and before['earlierMaps'] == original['history']['planningMaps'], 'Original BO2 coverage changed')
    for k in raw.keys() & pool3.keys():
        require(raw[k] == pool3[k], 'Inconsistent draft in overlapping archives')

    exposure = read_pinned(*win.RECEIPT)
    _, context = win.packet(calendar.PEER,'1127063',prior_evidence['pc2Packet'])
    proof = win.donors_for(context,exposure,win.CUTOFFS['1127063'])
    verified, evidence = {}, {}
    for k,row in proof.items():
        if row['leagueId'] != LEAGUE:
            continue
        donor = context['donors'][k]
        m = {key:donor[key] for key in ('matchId','seriesId','startedAtUs','completedAtUs','isPro')}
        m['players'] = sorted([dict(slot=p['slot'],heroId=p['heroId']) for p in donor['players']],key=lambda p:p['slot'])
        m['leagueId'] = LEAGUE
        bo2.validate_game(k,m,games[k])
        require(k not in raw or m == raw[k], 'Changed donor within the BO2 archive')
        verified[k] = m
        builds[k] = win.BUILD
        clocks.add_clock(times,verified,k,row,'pc2_verified_6882',SELECTED)
        evidence[k] = dict(**times[k], startedAtUs=m['startedAtUs'], build=builds[k], headerSha256=row['headerSha256'])
    require(len(verified) == 5 and leagues[LEAGUE]['tier'] == 'excluded', 'Reassess Asgard eligibility')
    receipts = dict(packet=prior_evidence['pc2Packet'], peer=prior_evidence['crossEvent'],
                    previousDrafts=sorted(other))
    peer = bo2.peer(receipts['peer'])
    builds.update(supplement(games,expected,verified,other,peer,receipts))
    conflicts = calendar_report['secondaryByFinish'][LEAGUE]['seriesDifferences']
    check_partition(expected, verified, other, conflicts, known)
    require(micros(guard['observedAt']) <= micros(receipts['draftsFetchedAt']), 'Stale draft supplement')
    all_maps = {**pool2,**pool3,**verified,**other}
    merge_times(times,screen['processing'])
    record = read_pinned(aug.WORK/'processing.json',aug.PROCESSING)
    for k,row in recent.metadata(record,['8922959800','8924259109'],all_maps,selected=aug.SELECTED).items():
        clocks.add_clock(times,all_maps,k,dict(row,fetchedAt=record['fetchedAt']),'pc1_aug01',SELECTED)
    prior_clock = bo2.peer(prior.PC2)['h3']['candidateClocks']['8926229092']
    clocks.add_clock(times,all_maps,'8926229092',prior_clock,'pc2_1127050',SELECTED)
    latest = verify_new_clocks(all_maps,times,micros(receipts['draftsFetchedAt']))
    headers = replay_builds(all_maps, micros(latest[CHECKS[0]]['fetchedAt']))
    builds.update(headers)
    series = {s:compare(s,ids,pool2 if s == bo2.SID else pool3,verified,other,times,builds,conflicts)
              for s,ids in groups.items()}
    require(all(v['blockedEvenWithAlternatives'] for v in series.values()), 'Reassess the outstanding series')
    rolling = sensitivity(groups, series, {**raw,**pool3}, verified, games, leagues, times, builds)
    report = dict(format='h3-1win-asgard-coverage-v1',scope='retrospective_1win_pair_screen',
                rollingWindow=rolling,
                selectedAt=SELECTED, exposureObservedAt=guard['observedAt'], receipts=receipts,
                fromInclusiveUs=str(since*10**6),untilExclusiveUs=str(prior.CUTOFF*10**6),
                bo3ArchiveFromUs=screen['fromInclusiveUs'], verifiedAsgard=evidence,
                unconfirmedIds=sorted(other), seriesConflicts=conflicts, additionalClocks=latest,
                checkedBuilds=headers, series=series, statusCounts=Counter(v['afterStatus'] for v in series.values()),
                inputs=dict(parent=aug.REPORT_SHA,calendar=calendar.REPORT_SHA,guard=GUARD,priorBo2=bo2.REPORT_SHA,
                            priorBo3=clocks.REPORT_SHA,exposure=win.RECEIPT[1],drafts=DRAFTS,headers=HEADERS,
                            processing=PROCESSING,locations=LOCATIONS,priorProcessing=aug.PROCESSING),
                queueChanged=False, verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0,
                remainingMaps=parent['remainingMaps'], trainingPerformed=False, independentEvaluation=False,
                targetOutcomesIncluded=False, scoringPerformed=False, deployable=False)
    return report, RollingInputs({**raw,**pool3}, verified, games, leagues, times,
                                 {**builds, **rolling['olderBuilds']}, baseline)


def build(provider=Path('../dotaanalitic/.tools')):
    return reconstruct(provider)[0]


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(statusCounts=result['statusCounts'],sha256=REPORT_SHA)))
