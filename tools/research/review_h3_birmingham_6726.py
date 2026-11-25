"""Verify build 6726's hero resource and inspect retrospective, same-event draft history."""
import argparse
import base64
from datetime import datetime
import gzip
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, inspect_history, load_sources
from plan_h3_bracket_requests import BASE, EVENTS, FIRST, LATEST, scheduled_requests
from plan_h3_series_requests import attach_locators, observations_through_dreamleague, rank_events
from review_h3_dreamleague_two_series import changed_coverage, record_evidence
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from review_h3_second_batches import PLAN, bracket_totals

SECOND = ('docs/evidence/s3-04-h3-second-batches.json','983ce97da3b80a76b44e97fc6371a1e65fb9d70bdd0a95aa90ead444ecff9d62')
CLIENT = ('.tools/h3-6726-client.json','f393068563e8d89c26b1a7c66513496addbe18457cff280de7c37dc83daa91b7')
REFS = ('.tools/h3-6726-refs.json','58b2daf36575efed7d4f764a481ad2aff146ed10616042266415223f5df29b74')
LOCATORS = ('.tools/h3-6726-queue-locators.json','8f49512ac5fdb69b8f06ab7f0d99e975cc814e2294521e5143063a8a7c6b33be')
REV = '7bcfcea189af22a098dcfaffb5d7efadbfe1b81a'
RAW = 'https://raw.githubusercontent.com/SteamTracking/GameTracking-Dota2/'+REV+'/game/dota/'
HISTORY = {
    '8741931257':'a04b83f7500bb8364eef87cc2985fa361a5ca0bc872857dbedde21b586071f70',
    'stratz-8741922328':'640e609c89336b33c406ca4a70daeb765d38aa9f47ead534b85fe70916257ea0',
    'stratz-8741931257':'b5d5e2bb687e78767f9791a22091cb32c7c2fa36665b9cb97ada14d6d1f4ade9',
}
REPORT = Path('docs/evidence/s3-04-h3-birmingham-6726.json')


def client_index(client, prior):
    def contents(name):
        row = client[name]
        data = gzip.decompress(base64.b64decode(row['gzipBase64'], validate=True))
        require(row['url'] == RAW+name and digest(data) == row['sha256'], 'Wrong archived client resource')
        return data
    fields = dict(line.split('=',1) for line in contents('steam.inf').decode().splitlines())
    require(fields['appID'] == '570' and fields['ServerVersion'] == fields['ClientVersion'] == '6726',
            'Wrong client identity')
    sha = digest(contents('pak01_dir.txt'))
    require(sha == prior['sha256'], 'Package index differs from verified build 6725')
    return sha


def candidate_context(target, pool, clocks):
    timely, possible = inspect_history(target, pool, clocks)
    context = coverage(possible, target)
    essential = []
    if context['covered']:
        essential = [m['matchId'] for m in possible
                     if not coverage([other for other in possible if other is not m], target)['covered']]
    return dict(eligibleHistory=sorted(m['matchId'] for m in timely),
                possibleHistory=sorted(m['matchId'] for m in possible), optimisticContext=context,
                essentialEvenIfAllOtherSourcesTimely=sorted(essential))


def event_history(maps, meta, league, builds, build, interval):
    return sorted((m for i,m in maps.items() if meta[i]['leagueId'] == league and builds.get(i,build) == build
                   and interval[0] <= int(m['startedAtUs']) < interval[1]), key=lambda m:m['matchId'])


def run():
    pins = (BASE, EVENTS, FIRST, LATEST, PLAN, SECOND, CLIENT, REFS)
    base, catalogue, first, latest, plan, second, client, refs = [read_pinned(*p) for p in pins]
    inputs = dict(pins)
    s = load_sources()
    require(digest(PINS.read_bytes()) == second['sourcePinsSha256'] == plan['sourcePinsSha256'], 'Corpus changed')
    builds, clocks = observations_through_dreamleague(s, latest, first, second)
    old, before = audit_rows(s, builds, clocks)
    require(all(v['complete'] == second['windows'][w]['after'] for w,v in old['windows'].items()),
            'Previous coverage changed')
    package_sha = client_index(client, s['birmSource']['indices']['6725'])
    s['matchingBirminghamIndices'] = {'6726':package_sha}
    require(len(refs) == 2 and refs[0]['commit']['message'].startswith('6728 |')
            and refs[1]['sha'] == REV and refs[1]['commit']['message'].startswith('6726 |'), 'Wrong build interval')
    interval = [int(datetime.fromisoformat(r['commit']['committer']['date']).timestamp())*10**6
                for r in reversed(refs)]
    require(interval[0] < interval[1], 'Reversed archive times')
    s['requestBuildIntervals'] = {'6726':interval}
    maps = index(s['history']['maps'])
    meta = index(s['meta'])
    targets = sorted(mid for mid,h in second['headers'].items() if h['serverBuild'] == '6726')
    require(len(targets) == 4 and all(before[i]['window'] == 'train' for i in targets), 'Wrong development targets')
    league, = {meta[i]['leagueId'] for i in targets}
    event, = [e for e in catalogue['events'] if e['leagueId'] == league]
    require(event['providerLeagueId'] == '19422', 'Unexpected league')
    headers, historical = {}, {}
    for key, sha in HISTORY.items():
        path = '.tools/h3-6726-history/'+key+'.json'
        inputs[path] = sha
        receipt = read_pinned(path, sha)
        if key.isdecimal():
            h = captured_header(key, maps[key], receipt)
            require(h['serverBuild'] == '6726' and meta[key]['leagueId'] == league, 'Wrong historical replay')
            record_evidence(builds, key, h['serverBuild'])
            headers[key] = h
        else:
            mid = key.removeprefix('stratz-')
            require(builds[mid] == '6726', 'History requires a verified replay')
            historical[mid] = clock_row(maps[mid], receipt, True, league=19422, version=184)
    pool = event_history(maps, meta, league, builds, '6726', interval)
    prior = {i:candidate_context(maps[i], pool, clocks) for i in targets}
    for mid,c in historical.items():
        record_evidence(clocks, mid, {k:c[k] for k in ('parsedDateTime','statsDateTime')})
    current, after = audit_rows(s, builds, clocks)
    totals = bracket_totals(after, plan['membership'])
    ready = {mid for mid,r in after.items() if r['complete']}
    events = rank_events(base,catalogue,s,builds,clocks,ready,plan['membership'])
    scheduled_requests(events,builds,clocks)
    return dict(format='h3-birmingham-6726-v1', inputs=inputs, sourcePinsSha256=second['sourcePinsSha256'],
                scope='exposed_development_only', canonicalPatch=None, strictEligibleMaps=current['strictEligibleMaps'],
                scored=False, trainingPerformed=False, deployable=False, build='6726', archiveRevision=REV,
                resourceSources={k:{field:r[field] for field in ('url','fetchedAt','sha256')} for k,r in client.items()},
                samePackageIndexAs='6725', packageIndexSha256=package_sha, requestWindowUs=interval,
                headers=headers, historicalClocks=historical, historyStratzVersionId=184,
                targets=[dict(matchId=i,series=after[i]['series'],cutoffAtUs=maps[i]['startedAtUs'],
                              clientDelta=after[i]['client'], beforeClockCheck=prior[i],
                              afterClockCheck=candidate_context(maps[i],pool,clocks), complete=after[i]['complete'])
                         for i in targets], newlyCoveredMaps=changed_coverage(before,after),
                windows={w:dict(frozen=v['complete'],bracketConfirmed=totals[w]) for w,v in current['windows'].items()},
                events=events), maps


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write','verify'))
    mode = parser.parse_args().mode
    result, maps = run()
    locators = read_pinned(*LOCATORS)
    attach_locators(result['events'],locators,maps)
    result['inputs'][LOCATORS[0]] = LOCATORS[1]
    if mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, ensure_ascii=False)+'\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Archived review differs')
    print(json.dumps(result['windows']))
