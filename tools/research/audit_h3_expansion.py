"""Measure input coverage in frozen H2 development series without scoring target outcomes."""
import argparse
import base64
from collections import defaultdict
from datetime import datetime
import gzip
import hashlib
import json
from math import isfinite
from pathlib import Path
import zlib

from audit_h3_training_profiles import client_profiles, index
from review_h3_ewc_clocks import coverage, processed_before
from audit_wallachia_client_stats import require

PINS = Path('tools/research/h3-expansion-source-pins.json')
REPORT = Path('docs/evidence/s3-04-h3-expansion.json')
WINDOWS = ('train', 'validation', 'calibration', 'development_test')
ROLES = {'Carry','Support','Disabler','Initiator','Nuker','Durable','Escape','Pusher'}


def digest(b):
    return hashlib.sha256(b).hexdigest()


def load_sources(archive_root=Path('.tools')):
    sources = {}
    for key, ref in json.loads(PINS.read_bytes()).items():
        path = Path(ref['path'])
        if path.parts[0] == '.tools':
            path = archive_root.joinpath(*path.parts[1:])
        b = path.read_bytes()
        require(digest(b) == ref['sha256'], 'Source changed: '+ref['path'])
        sources[key] = b if ref['path'].endswith('.txt') else json.loads(b)
    return sources


def observations(src):
    builds, clocks = {}, {}
    def add(mid, build):
        if build is not None:
            require(builds.setdefault(mid, build) == build, 'Conflicting replay headers')
    def add_headers(headers):
        for mid, h in headers.items():
            add(mid, h['serverBuild'])
    def add_clocks(rows):
        for mid, c in rows.items():
            times = {k:c[k] for k in ('parsedDateTime','statsDateTime')}
            require(clocks.setdefault(mid,times) == times, 'Conflicting processing times')
    birm = src['birmingham-clocks']
    for mid in birm['buildMapIds']:
        add(mid,birm['serverBuild'])
    add_headers(birm['replacements']['headers'])
    add_clocks(birm['historicalClocks'])
    add_clocks(birm['replacements']['clocks'])
    for name in ('dreamleague29-validation','dreamleague-6790-clocks','ewc-calibration-builds','late-pilot-builds'):
        add_headers(src[name]['headers'])
    add_clocks(src['dreamleague-6790-clocks']['clocks'])
    ewc = src['ewc-provider-clocks']
    # The EWC target receipts have no historical slot/hero/kill cross-check.
    add(ewc['replay']['url'].split('/')[-1].split('_')[0],ewc['replay']['serverBuild'])
    add_clocks({mid:c for mid,c in ewc['clocks'].items() if mid not in {r['matchId'] for r in ewc['targets']}})
    for window in src['three-pilot-clocks']['windows'].values():
        add_clocks(window['clocks'])
        if 'replacementReview' in window:
            r = window['replacementReview']
            add(r['matchId'],r['header']['serverBuild'])
    for h in src['wallachia-replay-revisions']['samples']:
        add(h['matchId'],h['directoryVersion'])
    require(clocks.keys() <= builds.keys(), 'Clock detached from build evidence')
    return builds, clocks


def exact_profiles(src, names):
    def raw(archive, rev):
        entry = archive['files'][rev]
        b = gzip.decompress(base64.b64decode(entry['gzipBase64'],validate=True))
        require(digest(b) == entry['sha256'], 'Invalid client byte hash')
        return b
    birm = raw(src['earlyClient'],'1f73c9aca23b30a29ca04308136f46fda86ad34e')
    crc, size = src['birmSource']['indices']['6725']['entries']['scripts/npc/npc_heroes.txt']
    require([zlib.crc32(birm),len(birm)] == [int(crc,16),size], 'Client 6725 archive index mismatch')
    binaries = {'6725':birm,'6852':base64.b64decode(src['ewcSource']['files']['6852']['scripts/npc/npc_heroes.txt'],validate=True)}
    for build, index_sha in src.get('matchingBirminghamIndices', {}).items():
        require(build not in binaries and index_sha == src['birmSource']['indices']['6725']['sha256'],
                'Different client package index')
        binaries[build] = birm
    for c in src['mayRefs']:
        build = c['commit']['message'].strip().removeprefix('Client ')
        require(build in {'6787','6788','6789','6790'} and build not in binaries, 'Unknown May client')
        binaries[build] = raw(src['mayClient'],c['sha']) if build == '6787' else src[build]
    require({'6725','6787','6788','6789','6790','6852'} <= binaries.keys(), 'Missing client revision')
    # Several revisions contain identical bytes. Parse a file only once.
    parsed = {}
    profiles = {}
    for build, binary in binaries.items():
        sha = digest(binary)
        if sha not in parsed:
            parsed[sha] = client_profiles(binary.decode('utf-8-sig'),names)
        profiles[build] = parsed[sha]
    wall = src['wallachia-full-client']
    blobs = {r['blob']:r for r in wall['heroValues']}
    for r in wall['revisions']:
        build = r['name'].removeprefix('Client ')
        profiles[build] = {}
        for hero, blob in r['heroBlobs'].items():
            row = blobs[blob]
            require(str(row['heroId']) == hero,'Wrong hero in client archive')
            profiles[build][int(hero)] = row
    return profiles


def differences(cards, sides):
    deltas = []
    for field in ('move_speed', 'attack_range'):
        means = []
        for side in sides:
            values = [cards.get(hero, {}).get(field) for hero in side]
            if len(values) != 5 or any(type(v) not in (int, float) or not isfinite(v) or v <= 0 for v in values):
                return None
            means.append(sum(values) / 5)
        deltas.append(means[0] - means[1])
    return [round(delta, 8) for delta in deltas]


def counts(rows, members):
    ids = {r['id'] for r in rows}
    require(all(r['series'] in members and r['id'] in members[r['series']] for r in rows),
            'Map missing from frozen series membership')
    whole = [k for k in {r['series'] for r in rows} if members[k] <= ids]
    return dict(maps=len(ids),wholeSeries=len(whole),mapsInWholeSeries=sum(len(members[k]) for k in whole))


def inspect_history(target, candidates, clocks):
    cutoff = int(target['startedAtUs'])
    prior = [m for m in candidates if m['isPro'] is True and m['seriesId'] and m['seriesId'] != target['seriesId']
             and cutoff-90*86400*10**6 <= int(m['startedAtUs']) < int(m['completedAtUs']) < cutoff]
    timely, possible = [], []
    for m in prior:
        c = clocks.get(m['matchId'])
        if c and processed_before(c, cutoff):
            timely.append(m)
        if c is None or all(v is None or v*10**6 < cutoff for v in c.values()):
            possible.append(m)
    return timely, possible


def repair_queue(rows, members, maps, meta, builds, clocks):
    """Prioritize partially covered series using draft overlap, before any new source requests."""
    ready = {r['id'] for r in rows if r['complete']}
    queue = []
    for key in sorted({r['series'] for r in rows if r['complete']}):
        missing = members[key] - ready
        known = {builds[mid] for mid in members[key] & ready}
        if not missing or len(known) != 1:
            continue
        sibling_build, = known
        targets = []
        for mid in sorted(missing):
            t = maps[mid]
            build = builds.get(mid,sibling_build)
            same = [m for i,m in maps.items() if builds.get(i) == build]
            timely, _ = inspect_history(t,same,clocks)
            has_pairs = coverage(timely,t)['covered']
            candidates = []
            if not has_pairs:
                pool = [m for i,m in maps.items() if meta[i]['leagueId'] == meta[mid]['leagueId']
                        and builds.get(i,build) == build and i not in {p['matchId'] for p in timely}]
                _, possible = inspect_history(t,pool,clocks)
                possible.sort(key=lambda m:(int(m['completedAtUs']),int(m['matchId'])))
                candidates = [m['matchId'] for m in possible if coverage([*timely,m],t)['covered']][:3]
            targets.append(dict(matchId=mid, observedBuild=builds.get(mid), buildToCheck=build,
                                coveredIfBuildMatches=has_pairs, singleHistoryCandidates=candidates))
        queue.append(dict(series=key, alreadyCovered=sorted(members[key]&ready), missing=targets))
    return sorted(queue,key=lambda g:(len(g['missing']),g['series']))


def audit():
    s = load_sources()
    return audit_sources(s, *observations(s))


def merge_verified_profiles(profiles, additional):
    for build in profiles.keys() & additional.keys():
        require(profiles[build] == additional[build], 'Conflicting client profile evidence')
    return {**additional, **profiles}


def audit_sources(s, builds, clocks, *, verified_client_profiles=None):
    rule = s['rules']
    require(rule['format'] == 'h3-expansion-source-policy-v1' and not rule['activationAllowed']
            and rule['speedAndRange']['missing'] == 'null_without_fallback'
            and rule['history']['lookbackDays'] == 90, 'Wrong comparison policy')
    require(not s['h2']['independentTest'] and not s['h2']['syntheticOnly'] and not s['history']['syntheticOnly'], 'Wrong cohort')
    maps = index(s['history']['maps'])
    require(builds.keys() <= maps.keys(), 'Map outside frozen history')
    require(clocks.keys() <= builds.keys(), 'Historical clock lacks a replay header')
    by_build = defaultdict(list)
    for mid, build in sorted(builds.items()):
        by_build[build].append(maps[mid])
        if mid in clocks:
            m = maps[mid]
            require(type(m['radiantWin']) is bool and m['isPro'] is True and
                    sorted(p['slot'] for p in m['players']) == [0,1,2,3,4,128,129,130,131,132] and
                    len({p['heroId'] for p in m['players']}) == 10 and
                    all(type(p['kills']) is int and p['kills'] >= 0 for p in m['players']), 'Incomplete historical facts')
    revisions = [(r['commit']['committer']['date'],r['sha']) for r in s['refs']]
    require(all(datetime.fromisoformat(a[0]) > datetime.fromisoformat(b[0]) for a,b in zip(revisions,revisions[1:])), 'Ambiguous catalogue order')
    catalogues = {k[4:]:{int(i):v for i,v in raw.items()} for k,raw in s.items() if k.startswith('cat-')}
    names = {}
    for cat in catalogues.values():
        for ident,hero in cat.items():
            require(ident == hero['id'] and names.setdefault(hero['name'],ident) == ident,'Catalogue identity changed')
    client = exact_profiles(s,names)
    if verified_client_profiles is not None:
        client = merge_verified_profiles(client, verified_client_profiles)
    dated = index(s['profile-comparison-plan']['maps'])
    members = defaultdict(set)
    meta = index(s['meta'])
    for mid,m in meta.items():
        if m['seriesProvider'] and m['sourceSeriesId']:
            key = json.dumps([m['seriesProvider'],m['sourceSeriesId']],separators=(',',':'))
            members[key].add(mid)
    refs = {w['window']:w['counts']['h2'] for w in s['development-coverage']['partitions']}
    require(s['development-coverage']['targetMapsWithCanonicalPatch'] == 0, 'Re-evaluate strict coverage')
    rows = []
    datasets = index(s['h2']['rows'])
    for mid, baseline in datasets.items():
        w = baseline['nominalWindow']
        if w not in WINDOWS or not baseline['pairedEligible']:
            continue
        t = maps[mid]
        side = baseline['teamASide']
        series = baseline['seriesKey']
        require(mid in members[series] and t['seriesId'] == json.loads(series)[1] and t['isPro'] is True and
                side in ('radiant','dire') and t['canonicalPatchId'] is None and
                set(baseline['inputs']) == {'eloLogit','observedHeroPracticeLog90Delta'} and all(isfinite(v) for v in baseline['inputs'].values()) and
                int(datetime.fromisoformat(baseline['startedAt']).timestamp()*10**6) == int(t['startedAtUs']), 'Target identity or time differs')
        players = sorted(t['players'], key=lambda p:p['slot'])
        require([p['slot'] for p in players] == [0,1,2,3,4,128,129,130,131,132] and len({p['heroId'] for p in players}) == 10, 'Invalid draft')
        sides = [[p['heroId'] for p in players[:5]],[p['heroId'] for p in players[5:]]]
        if side == 'dire':
            sides.reverse()
        rev = next(rev for at,rev in revisions if datetime.fromisoformat(at) < datetime.fromisoformat(baseline['startedAt']))
        cat = catalogues[rev]
        tags = all(h in cat and cat[h]['roles'] and set(cat[h]['roles']) <= ROLES for five in sides for h in five)
        cat_values = differences(cat,sides)
        build = builds.get(mid)
        values = differences(client.get(build,{}),sides)
        old = dated.get(mid)
        if old:
            require(old['seriesKey'] == series and old['teamASide'] == side and old['startedAt'] == baseline['startedAt'], 'Date-selected client alignment differs')
        timely, possible = inspect_history(t,by_build.get(build,[]),clocks)
        context = coverage(timely,t)['covered']
        potential = coverage(possible,t)['covered']
        rows.append(dict(id=mid, series=series, window=w, build=build, revision=rev, tags=bool(tags),
            client=values, catalogue=cat_values, datedClient=[round(old['inputs'][2]*10,8),round(old['inputs'][3]*100,8)] if old else None,
            timely=[m['matchId'] for m in timely], context=context, possibleWithClockChecks=potential,
            complete=bool(context and tags and values), alternative=bool(context and tags and cat_values)))
    summaries = {}
    for w in WINDOWS:
        section = [r for r in rows if r['window']==w]
        def count(pred):
            return counts([r for r in section if pred(r)], members)
        base = counts(section,members)
        require([base['maps'],base['wholeSeries'],base['mapsInWholeSeries']] ==
                [refs[w][k] for k in ('maps','wholeObservedSeries','mapsInWholeSeries')], 'H2 denominators differ')
        summaries[w] = dict(h2=base, catalogueTags=count(lambda r:r['tags']), datedClient=count(lambda r:r['datedClient']),
            targetBuild=count(lambda r:r['build']), exactClient=count(lambda r:r['client']), hasTimelyHistory=count(lambda r:r['timely']),
            context=count(lambda r:r['context']), possibleIfMissingClocksEarly=count(lambda r:r['possibleWithClockChecks'] and r['tags'] and r['client']),
            catalogueAlternative=count(lambda r:r['alternative']), complete=count(lambda r:r['complete']),
            differentExactVsCatalogue=count(lambda r:r['client'] and r['catalogue'] and r['client']!=r['catalogue']),
            differentDatedVsCatalogue=count(lambda r:r['datedClient'] and r['catalogue'] and r['datedClient']!=r['catalogue']))
    pilot = {r['id']:r for r in rows if r['complete']}
    for old in s['eight-map-inputs']['rows']:
        r = pilot[old['matchId']]
        require(r['build'] == old['serverBuild'] and r['revision'] == old['profiles']['source']['revision'] and
                set(old['context']['historyIds']) <= set(r['timely']), 'Frozen pilot lost an input')
    return dict(format='h3-full-development-input-coverage-v1', sourcePinsSha256=digest(PINS.read_bytes()),
                scored=False, trainingPerformed=False, deployable=False, strictEligibleMaps=0,
                inputsPolicy=s['rules'], sampleFloors=s['floors']['sampleFloors'], targetBuildEvidence=len(builds),
                crossCheckedHistoryClocks=len(clocks), windows=summaries,
                partiallyCoveredSeries=repair_queue(rows,members,maps,meta,builds,clocks), maps=rows)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode',choices=('write','verify'))
    args = parser.parse_args()
    result = audit()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8',newline='\n') as f:
            head = {k:v for k,v in result.items() if k!='maps'}
            f.write(json.dumps(head,indent=2)[:-2] + ',\n  "maps": [\n')
            f.write(',\n'.join('    '+json.dumps(row,separators=(',',':')) for row in result['maps'])+'\n  ]\n}\n')
    else:
        require(json.loads(REPORT.read_bytes()) == result, 'Frozen coverage differs')
    print(json.dumps({w:r['complete'] for w,r in result['windows'].items()}))
