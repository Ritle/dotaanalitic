"""Plan requests for already exposed H3 development series without fetching data or scoring outcomes."""
import argparse
from collections import Counter, defaultdict
from fractions import Fraction
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, differences, digest, exact_profiles, index, inspect_history, load_sources, observations
from review_h3_dreamleague_two_series import BASE, record_evidence
from review_h3_ewc_clocks import coverage
from review_h3_late_pilot_builds import read_pinned, require

LATEST = ('docs/evidence/s3-04-h3-dreamleague-two-series.json',
          '272c5b088c4194d9d708feebf2ef527ef8d20e30c1b5072893671c68f6affb16')
EVENTS = ('docs/evidence/s3-04-h3-event-patch-coverage.json',
          '7f17708a68e09addad002e3579c197af30ce7ae922e3cd2d420db2e47bcbb6e7')
LOCATORS = ('.tools/h3-queue-replay-locators.json',
            'b57dfb4ce5f1ace2056643b1bb9a4871ba062523a1658000f095efb0886cba0e')
REPORT = Path('docs/evidence/s3-04-h3-series-request-plan.json')
BATCH_SIZE = 3


def expected_build(mid, starts, builds, anchors, dated, intervals=None):
    if mid in builds or not anchors:
        return builds.get(mid)
    if mid in dated:
        build = dated[mid]
    else:
        nearest = min(anchors, key=lambda i: (abs(starts[i] - starts[mid]), starts[i], i))
        build = builds[nearest]
    bounds = (intervals or {}).get(build)
    return build if not bounds or bounds[0] <= starts[mid] < bounds[1] else None


def donor_options(target, pool, clocks, builds, hypothesis):
    # A dated build hypothesis only orders requests. A usable historical fact still needs a header and both clocks.
    timely, possible = inspect_history(target, pool, clocks)
    confirmed = [m for m in timely if hypothesis is not None and builds.get(m['matchId']) == hypothesis]
    known_ids = sorted(m['matchId'] for m in confirmed)
    if coverage(confirmed, target)['covered']:
        return known_ids, set()
    candidates = {m['matchId'] for m in possible if m['matchId'] not in clocks
                  and coverage([*confirmed, m], target)['covered']}
    return known_ids, candidates


def request_set(targets, donors, builds, clocks):
    return ({('header', mid) for mid in set(targets) | set(donors) if mid not in builds}
            | {('clock', mid) for mid in donors if mid not in clocks})


def choose_donors(group, previous, demand, builds, clocks, starts):
    needs = {mid for mid, candidates in group['options'].items() if candidates}
    selected = {}
    required = request_set(group['targets'], [], builds, clocks)
    while needs:
        donors = defaultdict(set)
        for mid in needs:
            for candidate in group['options'][mid]:
                donors[candidate].add(mid)

        def preference(item):
            donor, hits = item
            extra = request_set([], [donor], builds, clocks) - previous - required
            # Ties favor a reusable receipt, then the shortest temporal distance.
            return (Fraction(len(extra), len(hits)), -len(hits), -demand[donor],
                    max(starts[mid] - starts[donor] for mid in hits), donor)

        donor, hits = min(donors.items(), key=preference)
        required.update(request_set([], [donor], builds, clocks))
        for mid in sorted(hits):
            selected[mid] = donor
        needs -= hits
    return selected, required


def sufficient_witnesses(target, confirmed, donor, maps):
    # Remove redundant confirmed witnesses while preserving the exact coverage rule.
    kept = sorted(confirmed, key=lambda i: (int(maps[i]['completedAtUs']), i))
    for mid in kept.copy():
        trial = [maps[i] for i in kept if i != mid]
        if donor is not None:
            trial.append(maps[donor])
        if coverage(trial, target)['covered']:
            kept.remove(mid)
    witnesses = [maps[i] for i in kept]
    if donor is not None:
        witnesses.append(maps[donor])
    require(coverage(witnesses, target)['covered'], 'Proposed history cannot cover draft')
    return kept


def event_batch(groups, builds, clocks, starts, maps, *, batch_size=BATCH_SIZE):
    require(type(batch_size) is int and batch_size > 0, 'Invalid series batch size')
    demand = Counter(d for g in groups for d in set().union(*g['options'].values()))
    completed_requests, independent_cost = set(), 0
    queue = []
    remaining = groups.copy()
    while remaining and len(queue) < batch_size:
        offers = []
        for g in remaining:
            selected, required = choose_donors(g, completed_requests, demand, builds, clocks, starts)
            marginal = len(required - completed_requests)
            order = (Fraction(marginal, len(g['pending'])), marginal, -len(g['pending']),
                     min(starts[mid] for mid in g['targets']), g['series'])
            offers.append((order, g, selected, required))
        _, group, selected, required = min(offers, key=lambda o: o[0])
        remaining.remove(group)
        extra = required - completed_requests
        completed_requests |= required
        independent_cost += len(required)
        witnesses = {mid: sufficient_witnesses(maps[mid], ids, selected.get(mid), maps)
                     for mid, ids in group['confirmed'].items()}
        queue.append(dict(series=group['series'], targets=group['targets'], pending=group['pending'],
                          verifiedHistory=witnesses, historyToVerify=selected,
                          newHeaderIds=sorted(i for kind, i in extra if kind == 'header'),
                          newClockIds=sorted(i for kind, i in extra if kind == 'clock')))
    history_uses = defaultdict(set)
    for group in queue:
        for mid, donors in group['verifiedHistory'].items():
            for donor in donors:
                history_uses[donor].add(mid)
        for mid, donor in group['historyToVerify'].items():
            history_uses[donor].add(mid)
    return dict(batch=queue, candidateSeries=len(groups), remainingSeries=sorted(g['series'] for g in remaining),
                headerIds=sorted(i for kind, i in completed_requests if kind == 'header'),
                clockIds=sorted(i for kind, i in completed_requests if kind == 'clock'),
                uniqueRequests=len(completed_requests), savedDuplicateRequests=independent_cost-len(completed_requests),
                reusedHistory={k: sorted(v) for k,v in sorted(history_uses.items()) if len(v)>1})


def observations_through_dreamleague(sources, latest, *later_reports):
    builds, clocks = observations(sources)
    for report in (latest, *later_reports):
        for mid, h in report['headers'].items():
            if h['serverBuild'] is not None:
                record_evidence(builds, mid, h['serverBuild'])
        for mid, c in report['historicalClocks'].items():
            record_evidence(clocks, mid, {k:c[k] for k in ('parsedDateTime','statsDateTime')})
    return builds, clocks


def rank_events(base, catalogue, sources, builds, clocks, ready, membership=None, *,
                windows=('train', 'development_test'), batch_size=BATCH_SIZE, verified_client_profiles=None):
    maps = index(sources['history']['maps'])
    names = {hero['name']:hero['id'] for key, table in sources.items()
             if key.startswith('cat-') for hero in table.values()}
    profiles = exact_profiles(sources, names)
    if verified_client_profiles is not None:
        require(profiles.keys().isdisjoint(verified_client_profiles), 'Conflicting client profile evidence')
        profiles.update(verified_client_profiles)
    meta = index(sources['meta'])
    starts = {mid:int(m['startedAtUs']) for mid,m in maps.items()}
    members = defaultdict(set)
    for mid, m in meta.items():
        members[(m['seriesProvider'], m['sourceSeriesId'])].add(mid)
    events = {e['leagueId']: e for e in catalogue['events']}
    wall = sources['wallachia-full-client']
    versions = {r['revision']: r['name'].removeprefix('Client ') for r in wall['revisions']}
    dated = {r['matchId']: versions[r['clientRevision']] for r in wall['maps']}
    event_rows = defaultdict(list)
    for row in base['maps']:
        if row['window'] in windows:
            event_rows[(row['window'], meta[row['id']]['leagueId'])].append(row)
    eligible_history = defaultdict(list)
    for mid, m in maps.items():
        players = m['players']
        if (m['isPro'] is True and sorted(p['slot'] for p in players) == [0,1,2,3,4,128,129,130,131,132]
                and len({p['heroId'] for p in players}) == 10
                and all(type(p['kills']) is int and p['kills'] >= 0 for p in players)):
            eligible_history[meta[mid]['leagueId']].append(m)

    results = []
    for (window, league), rows in sorted(event_rows.items()):
        groups = defaultdict(list)
        for row in rows:
            groups[row['series']].append(row['id'])
        anchors = [mid for mid in builds if meta[mid]['leagueId'] == league]
        def hypothesis(mid):
            return expected_build(mid, starts, builds, anchors, dated, sources.get('requestBuildIntervals'))

        expected = {m['matchId']: hypothesis(m['matchId']) for m in eligible_history[league]}
        pools = defaultdict(list)
        for m in eligible_history[league]:
            pools[expected[m['matchId']]].append(m)
        by_build = defaultdict(list)
        excluded = Counter()
        for key, ids in sorted(groups.items()):
            if set(ids) != members[tuple(json.loads(key))]:
                excluded['incompleteFrozenSeries'] += 1
                continue
            if membership is not None and membership[key]['status'] != 'complete_map_list':
                excluded[membership[key]['status']] += 1
                continue
            pending = sorted(set(ids) - ready)
            if not pending:
                excluded['alreadyCovered'] += 1
                continue
            hypotheses = {hypothesis(mid) for mid in ids}
            if len(hypotheses) != 1:
                excluded['multipleBuildHypotheses'] += 1
                continue
            build, = hypotheses
            if build is not None:
                def has_profile(mid):
                    players = maps[mid]['players']
                    sides = [[p['heroId'] for p in players if (p['slot'] >= 128) == dire] for dire in (False, True)]
                    return differences(profiles.get(build, {}), sides) is not None
                if not all(has_profile(mid) for mid in pending):
                    excluded['missingClientProfile'] += 1
                    continue
            options, confirmed = {}, {}
            for mid in pending:
                known, candidates = donor_options(maps[mid], pools[build], clocks, builds, build)
                if not candidates and not coverage([maps[i] for i in known], maps[mid])['covered']:
                    break
                options[mid], confirmed[mid] = candidates, known
            if len(options) != len(pending):
                excluded['missingSingleDonorOrVerifiedHistory'] += 1
                continue
            by_build[build].append(dict(series=key, targets=sorted(ids), pending=pending,
                                        options=options, confirmed=confirmed))
        batches = [dict(buildHypothesis=build, **event_batch(gs, builds, clocks, starts, maps, batch_size=batch_size))
                   for build, gs in sorted(by_build.items(), key=lambda item: (item[0] is None, item[0]))]
        require(sum(b['candidateSeries'] for b in batches)+sum(excluded.values()) == len(groups),
                'Series denominator differs')
        results.append(dict(window=window, leagueId=league, name=events[league]['name'].strip(),
                            providerLeagueId=events[league]['providerLeagueId'], targetMaps=len(rows),
                            observedSeries=len(groups), confirmedBuilds=sorted({builds[i] for i in anchors}),
                            excluded=dict(sorted(excluded.items())), batches=batches))
    return results


def attach_locators(events, locators, maps):
    for event in events:
        for batch in event['batches']:
            missing_locators = []
            for mid in batch['headerIds']:
                receipt = locators[mid]
                require(receipt['sourceSha256'] == maps[mid]['receiptSha256'], 'Locator source mismatch')
                if receipt['url'] is None:
                    missing_locators.append(mid)
                else:
                    require(re.fullmatch(r'http://replay[0-9]+\.(?:valve\.net|dota2\.com\.cn)/570/'
                                         + mid + r'_[0-9]+\.dem\.bz2', receipt['url']), 'Replay locator mismatch')
            batch['missingLocalReplayLocators'] = missing_locators


def plan():
    base, latest, catalogue = [read_pinned(*p) for p in (BASE, LATEST, EVENTS)]
    sources = load_sources()
    require(digest(PINS.read_bytes()) == base['sourcePinsSha256'] == latest['sourcePinsSha256'],
            'Frozen corpus changed')
    builds, clocks = observations_through_dreamleague(sources, latest)
    ready = set(latest['newlyCoveredMaps']) | {r['id'] for r in base['maps'] if r['complete']}
    results = rank_events(base, catalogue, sources, builds, clocks, ready)
    attach_locators(results, read_pinned(*LOCATORS), index(sources['history']['maps']))
    return dict(format='h3-whole-series-request-plan-v1', inputs=dict([BASE,LATEST,EVENTS,LOCATORS]),
                sourcePinsSha256=base['sourcePinsSha256'], scope='exposed_development_only',
                maxFirstBatchPerBuild=BATCH_SIZE, modelTrained=False, outcomesScored=False,
                baselineCoverage={w:s['after'] for w,s in latest['windows'].items()}, events=results)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write','verify'))
    args = parser.parse_args()
    result = plan()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, ensure_ascii=False)+'\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Frozen request plan differs')
    for event in result['events']:
        print(event['window'], event['name'], [(b['buildHypothesis'], b['candidateSeries'], b['uniqueRequests'])
                                              for b in event['batches']])
