"""Replay EWC provider processing clocks on already exposed development maps (Python 3.14+)."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from review_h3_late_pilot_builds import cached_receipt, captured_header, read_pinned, require, sha
from review_h3_birmingham_build import pair_coverage

PINS = {
    '.tools/h3-ewc-clock-receipts-r1.json': '7c86144927cbf984e481f9877cc88b1902144ccf38d40167a01f64f857a26810',
    '.tools/s3-04-h3-kill-history-r2.json': '3f7e05b7f05eae22f605971de1dfe978e7c87f414d4d71426c0e55bcffbd5e1d',
    '.tools/s304-r2-metadata-r1.json': '24bd5a3261e755527e1111f9c9a32fe8b69676e6948551c7075e2eb5788a3ce7',
    'docs/evidence/s3-04-h3-ewc-patch.json': 'b8a69a64fee81ac1b17983123286751fde0ebcffdb154d4f6425aa021ccd0943',
    'docs/evidence/s3-04-h3-stratz-pilot-patches.json': '0ef6ab346b34a796a5c2291466b5a8b70703690a86bf694f4ad152f275ee6321',
}
REPORT = Path('docs/evidence/s3-04-h3-ewc-provider-clocks.json')
EXTRA = '8885473599'


def pack_receipts(directory, output):
    history = read_pinned('.tools/s3-04-h3-kill-history-r2.json', PINS['.tools/s3-04-h3-kill-history-r2.json'])
    match = next(m for m in history['maps'] if m['matchId'] == EXTRA)
    cached_receipt(directory, EXTRA, match, 19785)
    names = ['stratz-'+mid for mid in ['8886728756','8885871759','8886788497','8886893266',EXTRA]]
    names += ['od-8885871759','od-8886728756','od-'+EXTRA,'rulebook','rule-page',EXTRA]
    sources = {name:json.loads((directory/(name+'.json')).read_bytes()) for name in names}
    with output.open('x',encoding='utf8',newline='\n') as out:
        out.write(json.dumps(sources,separators=(',',':'),ensure_ascii=False)+'\n')


def body(receipt):
    require(receipt['status'] == 200 and sha(receipt['body'].encode()) == receipt['sha256'], 'Invalid source response')
    return json.loads(receipt['body'])


def clock_row(m, receipt, earlier, *, league=19785, version=188):
    payload = body(receipt)
    require(receipt['url'] == 'https://api.stratz.com/graphql' and not payload.get('errors'), 'Invalid STRATZ response')
    source = payload['data']['match']
    start, end = int(m['startedAtUs']), int(m['completedAtUs'])
    require(m['isPro'] is True and str(source['id']) == m['matchId'] and str(source['seriesId']) == m['seriesId']
            and source['leagueId'] == league and source['startDateTime'] * 10**6 == start
            and start + source['durationSeconds'] * 10**6 == end and source['gameVersionId'] == version,
            'Map, league, clocks or version differ')
    if earlier:
        slots = sorted((p['playerSlot'], p['heroId'], p['kills']) for p in source['players'])
        require(len(slots) == 10 and [s for s, _, _ in slots] == [0,1,2,3,4,128,129,130,131,132]
                and len({h for _, h, _ in slots}) == 10 and all(type(k) is int and k >= 0 for _, _, k in slots)
                and slots == sorted((p['slot'], p['heroId'], p['kills']) for p in m['players']),
                'Historical hero or kill projection differs')
    else:
        require(set(source) == {'id','seriesId','leagueId','startDateTime','durationSeconds','parsedDateTime',
                                'statsDateTime','gameVersionId'}, 'Unexpected target fields')
    parsed, stats = source['parsedDateTime'], source['statsDateTime']
    fetched = datetime.fromisoformat(receipt['fetchedAt']).timestamp()
    require(all(v is None or (type(v) is int and end <= v*10**6 and v <= fetched) for v in [parsed,stats]),
            'Processing time outside source bounds')
    return {'parsedDateTime':parsed, 'statsDateTime':stats, 'fetchedAt':receipt['fetchedAt']}


def processed_before(clock, cutoff_us):
    return all(type(v) is int and v * 10**6 < cutoff_us for v in (clock['parsedDateTime'], clock['statsDateTime']))


def coverage(history, target):
    counts = pair_coverage(history, target)
    known = {p['heroId'] for m in history for p in m['players'] if p['kills'] is not None}
    kill_counts = [sum(p['heroId'] in known for p in target['players'] if (p['slot'] >= 128) == dire)
                   for dire in (False, True)]
    return {'historyIds':[m['matchId'] for m in history], 'pairs':counts, 'heroesWithKills':kill_counts,
            'covered':all(counts.values()) and all(kill_counts)}


def build():
    receipts, history, meta, patch, prior_review = [read_pinned(p,h) for p,h in PINS.items()]
    maps = {m['matchId']:m for m in history['maps']}
    window = prior_review['windows']['calibration']
    targets = sorted((m for m in maps.values() if m['seriesId'] == window['seriesId']), key=lambda m:int(m['startedAtUs']))
    expected = {r['matchId'] for r in window['targets']}
    require(len(targets) == 2 and {m['matchId'] for m in targets} == expected, 'Pilot series membership changed')
    original = window['targets'][0]['priorMaps']
    require(all(r['priorMaps'] == original for r in window['targets']) and len(original) == 2, 'Pilot history changed')
    ids = [*original, *expected, EXTRA]
    clocks = {mid:clock_row(maps[mid],receipts['stratz-'+mid],mid not in expected) for mid in ids}
    require(all(maps[mid]['canonicalPatchId'] is None and maps[mid]['knownAtUs'] is None for mid in ids),
            'Strict evidence changed; review the new facts')
    builds = {m['matchId']:m['serverBuild'] for m in patch['maps']}
    replay = captured_header(EXTRA,maps[EXTRA],receipts[EXTRA])
    builds[EXTRA] = replay['serverBuild']
    require(all(builds[mid] == '6852' for mid in ids), 'Server build mismatch')
    # Pick by completion time, draft coverage and identity only. No target outcome enters selection.
    local_leagues = {r['leagueId'] for r in meta if r['matchId'] in expected}
    require(len(local_leagues) == 1, 'Expected one event')
    pool = [maps[r['matchId']] for r in meta if r['leagueId'] in local_leagues and r['matchId'] in maps]
    first = targets[0]
    pool = [m for m in pool if m['isPro'] is True and m['seriesId'] and m['seriesId'] != window['seriesId']
            and int(first['startedAtUs'])-90*86400*10**6 <= int(m['startedAtUs']) < int(m['completedAtUs']) < int(first['startedAtUs'])]
    require(len({m['matchId'] for m in pool}) == len(pool), 'Duplicate candidate history')
    retained = [maps[mid] for mid in original if processed_before(clocks[mid],int(first['startedAtUs']))]
    options = sorted((m for m in pool if m['matchId'] not in original and
                      all(coverage(retained+[m],t)['covered'] for t in targets)),
                     key=lambda m:(int(m['completedAtUs']),int(m['matchId'])))
    require(options and options[0]['matchId'] == EXTRA, 'Replacement differs from earliest eligible draft')
    rows = []
    for t in targets:
        cutoff = int(t['startedAtUs'])
        before = [maps[mid] for mid in original if processed_before(clocks[mid],cutoff)]
        after = before + ([maps[EXTRA]] if processed_before(clocks[EXTRA],cutoff) else [])
        rows.append({'matchId':t['matchId'], 'cutoffAtUs':t['startedAtUs'], 'originalAfterClockFilter':coverage(before,t),
                     'withReplacement':coverage(after,t), 'canonicalPatch':None, 'verifiedAsOf':False})
    archive = {}
    urls = {'rulebook':patch['rulebook']['url'], 'rule-page':'https://resources.esportsworldcup.com/en/competitive-ops/rulebooks/dota2'}
    for mid in [*original,EXTRA]:
        urls['od-'+mid] = 'https://api.opendota.com/api/matches/'+mid
    limit = datetime.fromtimestamp(int(targets[-1]['startedAtUs'])//10**6-1,timezone.utc).strftime('%Y%m%d%H%M%S')
    for key, url in urls.items():
        record = receipts[key]
        endpoint = urlsplit(record['url'])
        params = parse_qs(endpoint.query)
        require(endpoint.hostname == 'web.archive.org' and endpoint.path == '/cdx/search/cdx' and
                params['url'] == [url] and params['to'] == [limit] and params['matchType'] == ['exact'] and
                params['filter'] == ['statuscode:200'] and body(record) == [], 'Recheck archived evidence')
        archive[key] = {'target':url, 'through':limit, 'capturedRows':0}
    return {'format':'h3-ewc-provider-clocks-v1', 'inputs':PINS, 'seriesId':window['seriesId'], 'eventHistoryPool':len(pool),
            'alternativeIdsInOrder':[m['matchId'] for m in options], 'replay':replay, 'clocks':dict(sorted(clocks.items())),
            'coveredUsingProviderProcessingTimes':[r['matchId'] for r in rows if r['withReplacement']['covered']],
            'targets':rows, 'archive':archive, 'wholeVerifiedAsOfSeries':0, 'trainingPerformed':False, 'deployable':False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    modes = parser.add_subparsers(dest='mode',required=True)
    modes.add_parser('write')
    modes.add_parser('verify')
    pack = modes.add_parser('pack')
    pack.add_argument('directory',type=Path)
    pack.add_argument('output',type=Path)
    args = parser.parse_args()
    if args.mode == 'pack':
        pack_receipts(args.directory,args.output)
    else:
        report = build()
        if args.mode == 'write':
            with REPORT.open('x',encoding='utf8',newline='\n') as out:
                out.write(json.dumps(report,indent=2,allow_nan=False)+'\n')
        else:
            require(report == json.loads(REPORT.read_bytes()), 'Frozen clock review differs')
        print(json.dumps(report['targets']))
