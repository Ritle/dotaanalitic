"""Recheck the 1win rolling draft archive with pinned clocks and replay headers only."""
import argparse
from collections import Counter
from datetime import datetime, timezone
import json
from pathlib import Path
import re

from audit_h3_expansion import digest, index, load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_ewc_clocks import processed_before
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned
import review_h3_1win_asgard as previous
import review_h3_1win_clock_screen as clocks
from review_h3_1win_calibration import check_protected_groups
from review_h3_calendar_coverage import exposed

WORK = Path('.tools/h3-1win-rolling')
GUARD = '89078d6a01c29577b4042066db575897e480b41a7b9968bfb573db13321bebd7'
LIST = '44e6f3cd4d09e90aee5094e5c0cca983869bfbe94875876420f3c182f7c554ad'
PROCESSING = 'd91872bff62e807ef751b3a4f830dd53ac932565481d1b192f299369746ce730'
LOCATIONS = '43bbfe9c433a9e0f45881e1f23c08d281243470126dc36dd11a34c4d8a52aed9'
SELECTED = '2026-12-17T21:47:00Z'
REPORT_SHA = 'bf0cf246de8e260f8a7f61b0c6f27c98eab7c35fd503780e3323436fe5aabff6'
CHECKS = ['8920770467', '8920872222', '8921416387', '8922223454', '8922433138', '8922444358', '8922914090', '8922940920', '8923708184', '8923899787']
LOCATORS = ['8923708184', '8923899787', '8925788830', '8928118730', '8929037896']
HEADERS = {
    '8920872222': '4421992aca2b22d7e6419cb05695db38dfa82f32291d84c332c4d50833766330',
    '8921416387': '97c4f5ca9d8de39ff3c4500479ad0aa401bc5d5baf18e38a99b8976be9bf4d3f',
    '8922223454': 'd2a7f3f84e1af16a7a5ec67e50ffbc6de518d3d58c5e87014da0825a4c910007',
    '8922433138': 'fbd562a5595870047278dc1ab177b280c59ee93115ff487fd25a70959a12efa1',
    '8922444358': '520fbd6f8bb2563371056f8b4f4d5eede1c640b2b21cc7e819f007a537a8c622',
    '8922940920': 'a7304ba031cb7043afa16e4bc8939b4edc225ac958dd8bd3fc81a7aca1098840',
    '8923708184': 'dc4e05a5043231fcc433524570cbf35a48a39a5526b178de9601f2be85b3c198',
    '8923899787': '6ef43e9b1d0c4aaa3f77817124ea7ca66da33476ebd980fa01b6903dbb806c45',
    '8925788830': '9037eacd8d6e414d196b23804a127164b46c97ae7b2bc74e115290f1122930e1',
    '8928118730': '70697bee8b0a628632590b0676313a11515499d3dbfc77f9163007b87488204d',
    '8929037896': '0741a1e1078ac96bd005e4b15e19c8d2a8fe183b98e57969e84c26f6f6dc5585',
}
PEER = {
    'h3-pc2-1win-1127050-readiness-r1.json': '48aadbd6d007bb2708172636bfdd692dd1a15bf1c192b6e2032cc7f152079003',
    'h3-pc2-tier1-1win-playoffs-r1.json': '8f54801aa36ac2546d08e0f887755f771bf0d400e6137ba081033068ae78105d',
    'h3-pc2-asgard-later-6877-r1.json': '555e350c5be2a890198598e03bf38f4554aa82c33346e16b2bcdb517bc90cde3',
    'h3-pc2-1win-1125905-replacement-clocks-r1.json': '96f79fae0bb6de424071267c25e92e35052f6f921786a71d0e0afefbcda0480f',
}


def add_version(versions, mid, version):
    require(isinstance(version, str) and re.fullmatch('[1-9][0-9]+', version)
            and versions.setdefault(mid, version) == version, 'Missing or conflicting server build')


def peer_evidence(history, times, versions, observed):
    reports = read_pinned(WORK/'reports.json', LIST)['reports']
    def fetch(name):
        pin = PEER[name]
        entry, = [r for r in reports if r['name'] == name and r['sha256'] == pin]
        packet = previous.bo2.peer(pin)
        require(packet['format'] == entry['reportFormat'] and micros(entry['publishedAt']) <= observed,
                'Unbound peer publication')
        return packet, entry['publishedAt']

    # A previous pilot had an earlier cutoff. Reuse the two dates, never its eligibility flag.
    pilot, published = fetch('h3-pc2-1win-1125905-replacement-clocks-r1.json')
    k = CHECKS[0]
    clock = pilot['checkedHistoryClocks'][k]
    require(k in pilot['mandatoryHistoryIds'] and clock['providerGameVersionId'] == 189
            and re.fullmatch('[a-f0-9]{64}', clock['receiptSha256']) and clock['fetchedAt'],
            'Unbound earlier processing dates')
    clocks.add_clock(times, history, k, clock, 'pc2_1125905', published)
    builds, _ = fetch('h3-pc2-asgard-later-6877-r1.json')
    row, = [r for r in builds['knownWrongBuildWitnesses'] if r['matchId'] == k]
    require(row['prefixSha256'] == builds['inputs'][f'http-prefix-{k}.bz2']
            and row['mapReceiptSha256'] == builds['inputs'][f'od-{k}.json'], 'Unbound peer replay')
    add_version(versions, k, row['build'])
    headers = {k: row['headerSha256']}

    pair, _ = fetch('h3-pc2-1win-1127050-readiness-r1.json')
    targets = pair['h3']['targetReplayHeaders']
    require(set(targets) == set(pair['targetMapIds']) and not pair['targetOutcomesIncluded']
            and pair['seriesId'] == '1127050', 'Unexpected target projection')
    for mid, header in targets.items():
        require(history[mid]['seriesId'] == pair['seriesId'] and f'valve-{mid}.bz2' in pair['evidenceHashes'],
                'Wrong target replay')
        add_version(versions, mid, header['directoryVersion'])
        headers[mid] = header['headerSha256']
    playoff, _ = fetch('h3-pc2-tier1-1win-playoffs-r1.json')
    witness = playoff['suspectedFinalDonor']
    mid = witness['mapId']
    require(history[mid]['seriesId'] == '1127197'
            and witness['prefixSha256'] == playoff['inputs'][f'http-prefix-{mid}.bz2'], 'Wrong playoff map')
    add_version(versions, mid, witness['actualBuild'])
    headers[mid] = witness['headerSha256']
    require(all(re.fullmatch('[a-f0-9]{64}', value) for value in headers.values()), 'Invalid header digest')
    return headers


def locators(history, games, sources, provider, lower):
    """Reuse the original OpenDota receipt whenever the earlier corpus has one."""
    maps = index(sources['history']['maps'])
    urls = {}
    for k in HEADERS.keys() - set(LOCATORS):
        raw, url = archived_replay_receipt(maps[k], int(history[k]['leagueId']), archive_root=provider)
        require(json.loads(raw)['start_time'] == games[k]['start'], 'Wrong archived replay time')
        urls[k] = (url, maps[k]['receiptSha256'])
    receipt = read_pinned(WORK/'locations.json', LOCATIONS)
    query = ('SELECT match_id::text,series_id::text,leagueid::text,start_time,cluster,replay_salt FROM matches '
             f"WHERE match_id IN ({','.join(LOCATORS)}) AND lobby_type=1 AND game_mode=2 ORDER BY match_id")
    page = json.loads(receipt['body'])
    require(receipt['query'] == query and digest(receipt['body'].encode()) == receipt['sha256']
            and [r['match_id'] for r in page['rows']] == LOCATORS and page['rowCount'] == len(LOCATORS)
            and lower <= micros(receipt['fetchedAt']) <= micros(SELECTED), 'Changed locator batch')
    for row in page['rows']:
        k = row['match_id']
        require(k not in urls and row['series_id'] == history[k]['seriesId']
                and row['leagueid'] == history[k]['leagueId'] and row['start_time'] == games[k]['start']
                and all(type(row[f]) is int and row[f] > 0 for f in ('cluster','replay_salt')), 'Invalid locator')
        url = f"http://replay{row['cluster']}.valve.net/570/{k}_{row['replay_salt']}.dem.bz2"
        urls[k] = (url, receipt['sha256'])
    return urls, micros(receipt['fetchedAt'])


def local_headers(urls, lower, versions, sources, provider):
    maps = index(sources['history']['maps'])
    previous_id = '8922914090'
    previous_build, pin = previous.bo2.ESSENCE_HEADERS[previous_id]
    raw, url = archived_replay_receipt(maps[previous_id], 20009, archive_root=provider)
    urls = {**urls, previous_id:(url, digest(raw))}
    headers = {}
    for k,(url,source) in urls.items():
        old = k == previous_id
        path = Path('.tools/h3-1win-20009/replays')/f'{k}.json' if old else WORK/f'valve-{k}.json'
        receipt = read_pinned(path, pin if old else HEADERS[k])
        proof = captured_header(k, dict(receiptSha256=source), receipt)
        span = re.fullmatch(rf'bytes 0-{LIMIT-1}/(\d+)', receipt['contentRange'])
        require(proof['url'] == url and proof['httpStatus'] == 206 and receipt['etag']
                and span and int(span[1]) >= LIMIT and micros(proof['fetchedAt']) <= micros(SELECTED)
                and (proof['serverBuild'] == previous_build if old else lower <= micros(proof['fetchedAt'])),
                'Invalid or untimely header')
        add_version(versions,k,proof['serverBuild'])
        headers[k] = proof['headerSha256']
    return headers


def evidence(mid, target, cutoff, times, versions):
    clock = times[mid]
    timely = processed_before(clock, cutoff)
    same = versions[mid] == versions[target] if target in versions else None
    require(clock['fetchedAt'] and (not timely or same is not None), 'Missing decisive evidence')
    return dict(mapId=mid, timely=timely, sameBuild=same,
                reason='late' if not timely else 'different_build' if not same else 'compatible')


def reevaluate(sid, parent, ctx, times, versions):
    original = parent['series'][sid]
    ids = original['mapIds']
    before = parent['rollingWindow']['series'][sid]
    after, lower, timely = previous.rolling_screen(sid,ids,original,ctx.history,ctx.donors,
                                                   ctx.games,ctx.leagues,times,versions)
    require(before['status'] == 'needs_metadata' and str(lower*10**6) == before['fromInclusiveUs']
            and timely == before['timelyAsgardIds'] and after['earlierMaps'] == before['proDrafts'] + len(timely),
            'Changed history selection')
    cutoff = int(after['cutoffAtUs'])
    by_pair = {(g['mapId'],g['kind']):g for g in after['gaps']}
    reviewed = []
    for gap in before['previousBlockers']:
        target, kind = gap['mapId'], gap['kind']
        decisions = [evidence(k,target,cutoff,times,versions) for k in gap['unverified']]
        remaining = by_pair.get((target,kind))
        if remaining:
            accounted = set(remaining['late'] + remaining['differentBuild'])
            require(not remaining['unverified'] and set(gap['unverified']) <= accounted,
                    'Lost a historical candidate')
        reviewed.append(dict(mapId=target, kind=kind, targetBuild=versions.get(target), candidates=decisions,
                             remaining=remaining))
    blockers = [g for g in after['gaps'] if not g['unverified']]
    return dict(mapIds=ids, cutoffAtUs=after['cutoffAtUs'], fromInclusiveUs=before['fromInclusiveUs'],
                historyMaps=after['earlierMaps'], beforeStatus=before['status'], status=after['status'],
                reviewedPairs=reviewed, blockingGaps=len(blockers),
                pendingPairs=sum(bool(g['unverified']) for g in after['gaps']),
                targetBuilds={k:versions.get(k) for k in ids})


def secondary_leads(series, games, known):
    """Report only a date-level inventory. A finish date cannot prove a start time or pro status."""
    cal = previous.calendar
    pin = read_pinned(*cal.MANIFEST)['receipts'][cal.SUMMER]
    editions = read_pinned(cal.CACHE / cal.SUMMER,pin)['editions']
    frozen = read_pinned(EVIDENCE/'s3-04-h3-calendar-coverage.json',cal.REPORT_SHA)
    require(cal.secondary_index(editions,games) == frozen['secondaryByFinish'], 'Different secondary archive')
    def day(us):
        return datetime.fromtimestamp(int(us)//10**6, timezone.utc).date().isoformat()
    first = min(day(r['fromInclusiveUs']) for r in series.values())
    last = max(day(r['cutoffAtUs']) for r in series.values())
    counts = Counter()
    seen = set()
    for league,item in editions.items():
        for group in item['observedGroups']:
            if group['dateFrom'] <= last and first <= group['dateThrough']:
                missing = set(group['mapIds']) - games.keys()
                if missing:
                    counts[league] += len(missing)
                    seen.update(missing)
    return dict(sourceSha256=pin, finishDateFrom=first, finishDateThrough=last,
                absentFromCalendarByLeague=counts, alreadyRegisteredMapIds=len(seen & set(known['mapIds'])),
                usedAsHistory=False)


def reconstruct(provider):
    guard = read_pinned(WORK/'guard.json', GUARD)
    last = read_pinned(previous.WORK/'guard.json', previous.GUARD)
    observed = micros(guard['observedAt'])
    known = guard['inventory']
    require(known == last['inventory'] and guard['revisions'] == last['revisions']
            and micros(previous.SELECTED) < observed < micros(SELECTED), 'Recheck exposure')
    parent = read_pinned(EVIDENCE/'s3-04-h3-1win-asgard.json', previous.REPORT_SHA)
    reconstructed, ctx = previous.reconstruct(provider)
    require(fingerprint(reconstructed) == previous.REPORT_SHA, 'Earlier archive no longer reproducible')
    rolling = parent['rollingWindow']
    scope = rolling['needsMetadata']
    wanted = {mid for s in scope for g in rolling['series'][s]['previousBlockers'] for mid in g['unverified']}
    targets = {mid for s in scope for mid in parent['series'][s]['mapIds']}
    require(sorted(wanted) == CHECKS and not wanted & targets and set(HEADERS) <= wanted | targets
            and all(exposed(known,s,parent['series'][s]['mapIds']) for s in scope), 'Changed review scope')
    sources = load_sources()
    groups = {ctx.games[k]['series'] for k in wanted | targets}
    check_protected_groups(provider,ctx.baseline,sources,{
        s:[k for k,g in ctx.games.items() if g['series'] == s] for s in groups})
    for k in wanted | targets:
        previous.bo2.validate_game(k,ctx.history[k],ctx.games[k])

    versions = dict(ctx.builds)
    clocks_added = {}
    headers = peer_evidence(ctx.history,clocks_added,versions,observed)
    capture = read_pinned(WORK/'processing.json',PROCESSING)
    require(observed <= micros(capture['fetchedAt']), 'Stale STRATZ capture')
    latest = previous.recent.metadata(capture,CHECKS[1:],ctx.history,selected=SELECTED)
    for k,row in latest.items():
        clocks.add_clock(clocks_added,ctx.history,k,dict(row,fetchedAt=capture['fetchedAt']),'pc1_rolling',SELECTED)
    times = dict(ctx.times)
    previous.merge_times(times,clocks_added)
    urls, lower = locators(ctx.history,ctx.games,sources,provider,micros(capture['fetchedAt']))
    headers.update(local_headers(urls,lower,versions,sources,provider))
    require(wanted <= headers.keys() and wanted == clocks_added.keys(), 'Partial metadata review')
    series = {s:reevaluate(s,parent,ctx,times,versions) for s in scope}
    require(all(row['blockingGaps'] for row in series.values()), 'Review potential new coverage before queuing')
    candidates = {k:dict(**clocks_added[k], startedAtUs=ctx.history[k]['startedAtUs'], build=versions[k],
                         headerSha256=headers[k], registered=exposed(known,ctx.history[k]['seriesId'],[k]))
                  for k in CHECKS}
    report = dict(format='h3-1win-rolling-coverage-v1',scope='retrospective_1win_pair_screen',
                selectedAt=SELECTED, exposureObservedAt=guard['observedAt'], lookbackHours=rolling['lookbackHours'],
                candidates=candidates, series=series, statusCounts=Counter(r['status'] for r in series.values()),
                secondaryInventory=secondary_leads(series,ctx.games,known),
                inputs=dict(parent=previous.REPORT_SHA,guard=GUARD,registryList=LIST,peerReports=PEER,
                            processing=PROCESSING,locations=LOCATIONS,headers=HEADERS,
                            priorHeader=previous.bo2.ESSENCE_HEADERS['8922914090'][1]),
                queueChanged=False, verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0,
                remainingMaps=parent['remainingMaps'], trainingPerformed=False, independentEvaluation=False,
                targetOutcomesIncluded=False, scoringPerformed=False, deployable=False)
    return report, parent, ctx, times, versions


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
