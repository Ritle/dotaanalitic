"""Only locate missing pairs in STRATZ drafts. Never promote secondary leads to pro history."""
import argparse
from collections import Counter
from datetime import datetime, timezone
from itertools import combinations
import json
from pathlib import Path

from audit_h3_expansion import digest, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_birmingham_build import pair_coverage
from review_h3_ewc_clocks import body, processed_before
from review_h3_late_pilot_builds import read_pinned
import review_h3_1win_asgard as asgard
import review_h3_1win_calibration as win
import review_h3_1win_rolling as rolling
import review_h3_calendar_coverage as calendar

WORK = Path('.tools/h3-1win-spectral')
GUARD = '89fe2b59f6180c04c82db2462fe3896a9498131bdf2f71fb0d12a6b731b47feb'
LOOKUP = '13410e5c5ec5a91500d3879563619a03bc960d1d8bd71aeb8403f6df5f1f88cb'
INDEX = '5a566381c661e20f24cfcc036767c4f50e4f9ec56f163c87ba649dcb168bd728'
BATCHES = [
    'ae09238f0543f931237e7082c0a6670a337664c4527f452205ed4c5fa66a0e26',
    '0c700606a6caac03f46c4f9db0304ced7192942519ed858b5c388145ce1c4e64',
    'fb64240d07e21fcac267ca6c41981a6e51aeaf9cdee2268dafbe616323588675',
    'b144c5224f2a83bf1db558a7762a6726bb5513420118cc2ec5dd08fb7c6ce91a',
]
DISCOVERY = [
    ('locators.json','8641a648fcefdee6ce941cb78f202a5be81044833091dcdd8543ebe1198f8462'),
    ('extra-locators.json','1545cd104c369121da6f8027042b510631ee948bfa28bab6346c428fbeb7133b'),
]
FIELDS = 'id seriesId leagueId startDateTime durationSeconds lobbyType gameMode parsedDateTime statsDateTime gameVersionId players { playerSlot heroId }'
SELECTED = '2026-12-17T22:02:00Z'
REPORT_SHA = '2db1083686dbda6ba58937dbdd5507cbd87c8455d7ec54423f8cb9cd64d179cb'


def check_groups(groups, games, splits):
    """Check all siblings, including those outside the date slice or already in OpenDota."""
    for sid, ids in groups.items():
        siblings = set(ids) | {k for k,g in games.items() if g['series'] == sid}
        require(calendar.positive(sid) and not win.memberships(splits,sid,siblings), 'Reserved or duplicate series')


def inventory(parent, ctx, known, provider):
    plan = parent['secondaryInventory']
    pin = read_pinned(*calendar.MANIFEST)['receipts'][calendar.SUMMER]
    editions = read_pinned(calendar.CACHE/calendar.SUMMER,pin)['editions']
    frozen = read_pinned(EVIDENCE/'s3-04-h3-calendar-coverage.json',calendar.REPORT_SHA)
    require(plan['sourceSha256'] == pin and calendar.secondary_index(editions,ctx.games) == frozen['secondaryByFinish'],
            'Different secondary source')
    leads, groups = {}, {}
    for league,item in editions.items():
        for group in item['observedGroups']:
            start, end, sid = group['dateFrom'], group['dateThrough'], group['seriesId']
            if start > plan['finishDateThrough'] or end < plan['finishDateFrom']:
                continue
            missing = set(group['mapIds']) - ctx.games.keys()
            if missing:
                require(sid not in groups and start <= end, 'Ambiguous series inventory')
                groups[sid] = group['mapIds']
                for k in missing:
                    leads[k] = (league,sid,start,end)
    counts = Counter(v[0] for v in leads.values())
    require(len(leads) == 38 and len(groups) == 17 and counts == plan['absentFromCalendarByLeague']
            and not set(leads).intersection(known['mapIds'])
            and not set(groups).intersection(known['openDotaSeriesIds']), 'Changed lead inventory')
    splits = win.protected_splits(provider,load_sources(),set(counts))
    baseline = ctx.baseline['rows']
    splits['calibration'] = ({r['matchId'] for r in baseline},{r['seriesKey'] for r in baseline})
    check_groups(groups,ctx.games,splits)
    return leads, groups, counts


def check_absence(ids, observed, *, work=WORK, lookup_sha=LOOKUP, index_sha=INDEX, selected=SELECTED):
    lookup = read_pinned(work/'lookup.json',lookup_sha)
    query = f"""SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier,m.cluster,m.replay_salt,
array_agg(p.player_slot ORDER BY p.player_slot) AS slots,array_agg(p.hero_id ORDER BY p.player_slot) AS heroes,
(count(*) over())::int AS total
FROM matches m LEFT JOIN leagues l ON l.leagueid=m.leagueid LEFT JOIN player_matches p ON p.match_id=m.match_id
WHERE m.match_id IN ({','.join(ids)})
GROUP BY m.match_id,m.series_id,m.leagueid,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier,m.cluster,m.replay_salt
ORDER BY m.match_id LIMIT {len(ids)+1}"""
    page = json.loads(lookup['body'])
    require(lookup['query'] == query and digest(lookup['body'].encode()) == lookup['sha256']
            and page['err'] is None and page['command'] == 'SELECT' and page['rowCount'] == 0 and page['rows'] == []
            and observed <= micros(lookup['fetchedAt']), 'Reconcile new OpenDota metadata')
    idx = read_pinned(work/'index.json',index_sha)
    require(idx['ids'] == ids and idx['found'] == [] and observed <= micros(idx['observedAt']) <= micros(selected),
            'Recheck shared map index')
    return micros(lookup['fetchedAt'])


def project(k, row, lead, fetched):
    """Verify binding and processing times without inferring pro status or a replay build."""
    league, sid, first, last = lead
    numeric = ('id','seriesId','leagueId','startDateTime','durationSeconds','gameVersionId',
               'parsedDateTime','statsDateTime')
    require(isinstance(row,dict) and set(row) == {*numeric,'players','lobbyType','gameMode'}
            and all(type(row[f]) is int and row[f] > 0 for f in numeric)
            and (str(row['id']),str(row['seriesId']),str(row['leagueId'])) == (k,sid,league)
            and row['lobbyType'] == 'PRACTICE' and row['gameMode'] == 'CAPTAINS_MODE', 'Unbound STRATZ map')
    start = row['startDateTime']
    end = start + row['durationSeconds']
    require(all(end <= row[f] <= micros(fetched)//10**6 for f in ('parsedDateTime','statsDateTime'))
            and first <= datetime.fromtimestamp(end,timezone.utc).date().isoformat() <= last,
            'Invalid processing dates or Spectral finish date')
    players = row['players']
    require(isinstance(players,list) and len(players) == 10
            and all(isinstance(p,dict) and set(p) == {'playerSlot','heroId'} and type(p['playerSlot']) is int
                    and type(p['heroId']) is int and p['heroId'] > 0 for p in players)
            and sorted(p['playerSlot'] for p in players) == SLOTS
            and len({p['heroId'] for p in players}) == 10, 'Incomplete STRATZ draft')
    return dict(matchId=k, seriesId=sid, leagueId=league, isPro=None, serverBuild=None,
                startedAtUs=str(start*10**6), completedAtUs=str(end*10**6), fetchedAt=fetched,
                parsedDateTime=row['parsedDateTime'], statsDateTime=row['statsDateTime'],
                gameVersionId=row['gameVersionId'],
                players=sorted([dict(slot=p['playerSlot'],heroId=p['heroId']) for p in players],key=lambda p:p['slot']))


def drafts(leads, groups, games, lower, *, work=WORK, batches=BATCHES, selected=SELECTED):
    result = {}
    for n,pin in enumerate(batches):
        receipt = read_pinned(work/f'batch-{n+1}.json',pin)
        data = body(receipt)
        ids = sorted(leads)[10*n:10*(n+1)]
        query = 'query H3Spectral { ' + ' '.join(f'm{k}:match(id:{k}) {{ {FIELDS} }}' for k in ids) + ' }'
        require(receipt['url'] == 'https://api.stratz.com/graphql' and receipt['query'] == query
                and lower <= micros(receipt['fetchedAt']) <= micros(selected) and not data.get('errors')
                and set(data['data']) == {'m'+k for k in ids}, 'Changed STRATZ batch')
        lower = micros(receipt['fetchedAt'])
        for k in ids:
            result[k] = project(k,data['data']['m'+k],leads[k],receipt['fetchedAt'])
    require(result.keys() == leads.keys(), 'Partial STRATZ review')
    for ids in groups.values():
        spans = [(int(result[k]['startedAtUs']),int(result[k]['completedAtUs'])) if k in result else
                 (games[k]['start']*10**6,games[k]['end']*10**6) for k in ids]
        require(all(a[1] < b[0] for a,b in zip(spans,spans[1:])), 'Overlapping or reversed maps')
    return result, lower


def shared_pairs(draft, target, kind):
    require(kind in ('radiantAlly','direAlly'), 'Review non-ally gap separately')
    def pairs(m,dire):
        heroes = sorted(p['heroId'] for p in m['players'] if (p['slot'] >= 128) == dire)
        return set(combinations(heroes,2))
    hits = (pairs(draft,True) | pairs(draft,False)) & pairs(target,kind == 'direAlly')
    require(len(hits) == pair_coverage([draft],target)[kind], 'Unexpected pair count')
    return [list(pair) for pair in sorted(hits)]


def scan(maps, target, kind, lower, cutoff):
    require(lower < cutoff <= int(target['startedAtUs']), 'Invalid series cutoff')
    timely, late = {}, []
    for k,m in maps.items():
        if m['seriesId'] == target['seriesId'] or not lower <= int(m['startedAtUs']) < int(m['completedAtUs']) < cutoff:
            continue
        hits = shared_pairs(m,target,kind)
        if hits:
            if processed_before(m,cutoff):
                timely[k] = hits
            else:
                late.append(k)
    return dict(mapId=target['matchId'],kind=kind,timely=timely,late=sorted(late))


def review_series(parent, earlier, ctx, maps):
    results = {}
    window = earlier['rollingWindow']
    require(set(parent['series']) == set(window['needsMetadata']), 'Changed follow-up scope')
    for sid, baseline in window['series'].items():
        original = earlier['series'][sid]
        ids = original['mapIds']
        cutoff = int(original['cutoffAtUs'])
        lower = int(baseline['fromInclusiveUs'])
        require(cutoff - lower == window['lookbackHours']*3600*10**6
                and cutoff == int(ctx.history[ids[0]]['startedAtUs']), 'Changed rolling boundaries')
        if sid in parent['series']:
            row = parent['series'][sid]
            gaps = [p['remaining'] for p in row['reviewedPairs'] if p['remaining']]
            require(row['mapIds'] == ids and row['cutoffAtUs'] == original['cutoffAtUs']
                    and row['fromInclusiveUs'] == baseline['fromInclusiveUs']
                    and len(gaps) == row['blockingGaps'], 'Incomplete follow-up')
            versions = row['targetBuilds']
        else:
            review, _, _ = asgard.rolling_screen(sid,ids,original,ctx.history,ctx.donors,
                                                 ctx.games,ctx.leagues,ctx.times,ctx.builds)
            gaps = [p for p in review['gaps'] if not p['unverified']]
            require(review['status'] == baseline['status'], 'Changed archived decision')
            versions = ctx.builds
        require(gaps and all(p['mapId'] in ids and not p['unverified'] for p in gaps), 'Unexpected gap inventory')
        found = []
        for g in gaps:
            mid = g['mapId']
            hits = scan(maps,ctx.history[mid],g['kind'],lower,cutoff)
            found.append(dict(**hits,targetBuild=versions.get(mid)))
        results[sid] = dict(mapIds=ids, cutoffAtUs=str(cutoff), fromInclusiveUs=str(lower), blockingPairs=found,
                            allHaveTimelyLeads=all(p['timely'] for p in found))
    return results


def locate(series, maps, first_scope, lower):
    """Reuse the match query contract. A cluster alone cannot determine a replay URL."""
    def leads(scope):
        return {k for s in scope for pair in series[s]['blockingPairs'] for k in pair['timely']}
    first = leads(first_scope)
    all_ids = leads(series)
    for (name,pin), ids in zip(DISCOVERY,[first,all_ids-first],strict=True):
        capture = read_pinned(WORK/name,pin)
        require(ids and lower <= micros(capture['fetchedAt']), 'Invalid discovery order')
        lower = micros(capture['fetchedAt'])
        asgard.recent.metadata(capture,sorted(ids),maps,discovery=True,selected=SELECTED)
    return {k:dict(**{field:value for field,value in maps[k].items() if field != 'players'},
                   draftSha256=fingerprint(maps[k]['players']), replayLocatorAvailable=False) for k in sorted(all_ids)}


def build(provider=Path('../dotaanalitic/.tools')):
    guard = read_pinned(WORK/'guard.json',GUARD)
    last = read_pinned(rolling.WORK/'guard.json',rolling.GUARD)
    observed = micros(guard['observedAt'])
    require(guard['inventory'] == last['inventory'] and guard['revisions'] == last['revisions']
            and micros(rolling.SELECTED) < observed < micros(SELECTED), 'Recheck exposure')
    parent = read_pinned(EVIDENCE/'s3-04-h3-1win-rolling.json',rolling.REPORT_SHA)
    earlier, ctx = asgard.reconstruct(provider)
    require(fingerprint(earlier) == asgard.REPORT_SHA, 'Changed 96-hour history')
    leads, groups, counts = inventory(parent,ctx,guard['inventory'],provider)
    maps, lower = drafts(leads,groups,ctx.games,check_absence(sorted(leads),observed))
    series = review_series(parent,earlier,ctx,maps)
    candidates = locate(series,maps,parent['series'],lower)
    return dict(format='h3-1win-spectral-draft-audit-v1',scope='unregistered_draft_lookup_only',
                selectedAt=SELECTED, exposureObservedAt=guard['observedAt'], lookbackHours=parent['lookbackHours'],
                mapsByLeague=counts, sourceGroups=len(groups), mapIds=sorted(maps), stratzDrafts=len(maps),
                openDotaRows=0, sharedMapEntries=0, registeredMaps=0, candidates=candidates, series=series,
                inputs=dict(parent=rolling.REPORT_SHA, archive=asgard.REPORT_SHA, calendar=calendar.REPORT_SHA,
                            spectral=parent['secondaryInventory']['sourceSha256'], guard=GUARD, explorer=LOOKUP,
                            registryIndex=INDEX, stratz=BATCHES, locatorChecks=dict(DISCOVERY)),
                queueChanged=False, verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0,
                remainingMaps=parent['remainingMaps'], trainingPerformed=False, independentEvaluation=False,
                targetOutcomesIncluded=False, scoringPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(drafts=result['stratzDrafts'],candidates=len(result['candidates']),sha256=REPORT_SHA)))
