"""Bound whole-series pair coverage with one hypothetical build per Lunar history map."""
import argparse
from itertools import product
import json
from pathlib import Path

from audit_h3_expansion import load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_birmingham_build import pair_coverage
from review_h3_ewc_1121211 import PLAN
from review_h3_ewc_clock_screen import exposed
from review_h3_ewc_clocks import processed_before
from review_h3_late_pilot_builds import read_pinned
import review_h3_1win_1126732 as opener
import review_h3_1win_asgard as asgard
import review_h3_1win_rolling as rolling
import review_h3_1win_spectral as spectral
import review_h3_ti_spectral as previous

WORK = Path('.tools/h3-1win-lunar')
GUARD = '05ec9ea428a31e65b182b90f772fc8eb43a0900f74e0e0f920fcf806df20872e'
REPORT_SHA = '954b63a18092e65f6cfab9cf9220fb87c7b4f3a215825ef1feb44fb938207e74'
BUILDS = ('6882', '6884')
HOUR = 3600 * 10**6


def planning_bounds(games, versions):
    """Use observed replay starts as anchors, never as client release or deployment dates."""
    hint = opener.peer(opener.HINT)
    plan = read_pinned(*PLAN)
    playoff = opener.peer(rolling.PEER['h3-pc2-tier1-1win-playoffs-r1.json'])
    anchors = {}
    for build in ('6878', *BUILDS):
        starts = sorted((games[k]['start'] * 10**6, k) for k, v in versions.items() if v == build)
        require(starts, 'Missing replay evidence')
        anchors[build] = dict(firstMapId=starts[0][1], firstStartUs=str(starts[0][0]),
                              lastMapId=starts[-1][1], lastStartUs=str(starts[-1][0]), maps=len(starts))
    first = micros(hint['archiveReferenceUtc'])
    extended = micros(hint['extendedSearchFromUtc'])
    last_82 = int(anchors['6882']['lastStartUs'])
    first_84 = int(anchors['6884']['firstStartUs'])
    small, large = (plan['searchMethod'][k] for k in ('baseMarginHours', 'extendedMarginHours'))
    require(hint['workingBuild'] == '6882' and small == 2 and large == 8
            and playoff['diagnosticBoundaryMarginSeconds'] == small * 3600
            and playoff['suspectedFinalDonor']['mapId'] == anchors['6882']['lastMapId']
            and first-large*HOUR <= extended < first-small*HOUR
            and first <= int(anchors['6882']['firstStartUs']) <= last_82 < first_84,
            'Review search hints and observed transitions')
    # Widen the entire interval between observations in both directions. The original
    # 6884 client calendar is not present. Also test with no lower bound for 6884.
    def bounds(start, margin):
        return {'6882': dict(fromUs=str(start), untilUs=str(first_84 + margin*HOUR)),
                '6884': dict(fromUs=str(last_82 - margin*HOUR), untilUs=None)}
    wide = bounds(extended, large)
    return dict(observed=anchors, archiveReference6882Us=str(first), archiveDatesUsedForPlanningOnly=True,
                exact6884ReleaseKnown=False, windows=dict(
                    base=bounds(first-small*HOUR, small), extended=wide,
                    unrestricted6884={'6882': wide['6882'], '6884': None}, unrestricted=dict.fromkeys(BUILDS)))


def options(maps, limits):
    """An unrestricted version still needs a timely draft in the same 96-hour history."""
    def inside(t, window):
        return window is None or (int(window['fromUs']) <= t and
                                  (window['untilUs'] is None or t < int(window['untilUs'])))
    return {k: [v for v in BUILDS if inside(int(m['startedAtUs']), limits[v])] for k, m in maps.items()}


def sources_for(target, kind, candidates, lower, cutoff):
    require(lower < cutoff <= int(target['startedAtUs']), 'Invalid series cutoff')
    return sorted(k for k, m in candidates.items() if m['seriesId'] != target['seriesId']
                  and lower <= int(m['startedAtUs']) < int(m['completedAtUs']) < cutoff
                  and processed_before(m, cutoff) and pair_coverage([m], target)[kind])


def requirements(packet, archive, ctx, times, versions, maps):
    """Recheck every gap, including those with unverified non-Lunar alternatives."""
    result = {}
    for sid, case in packet['series'].items():
        ids, cutoff = case['mapIds'], int(case['cutoffAtUs'])
        original = archive['series'][sid]
        audit, lower, _ = asgard.rolling_screen(sid, ids, original, ctx.history, ctx.donors,
                                                ctx.games, ctx.leagues, times, versions)
        require(ids == original['mapIds'] and int(audit['cutoffAtUs']) == cutoff
                and lower * 10**6 == int(case['fromInclusiveUs']) == cutoff - 96*HOUR,
                'Changed whole series or history boundaries')
        gaps = []
        for g in audit['gaps']:
            mid, kind = g['mapId'], g['kind']
            sources = sources_for(ctx.history[mid], kind, maps, lower * 10**6, cutoff)
            gaps.append(dict(mapId=mid, kind=kind, targetBuild=versions.get(mid),
                             otherUnverified=len(g['unverified']), lunarIds=sources))
        blocking = [(g['mapId'], g['kind'], g['targetBuild'], g['lunarIds'])
                    for g in gaps if not g['otherUnverified']]
        require(blocking and blocking == [(p['mapId'], p['kind'], p['targetBuild'], sorted(p['timely']))
                                          for p in case['blockingPairs']], 'Changed blocking gaps')
        result[sid] = dict(mapIds=ids, cutoffAtUs=str(cutoff), fromInclusiveUs=case['fromInclusiveUs'], gaps=gaps,
                           missingTargetHeaders=[k for k in ids if k not in versions])
    return result


def unresolved_pairs(series, allowed, history):
    """Keep hard blockers separate from gaps with unverified historical alternatives."""
    result = {}
    for sid, case in series.items():
        pairs = []
        for g in case['gaps']:
            if g['otherUnverified']:
                continue
            mid, kind = g['mapId'], g['kind']
            require(kind in ('radiantAlly', 'direAlly'), 'Review opposing pairs separately')
            heroes = sorted(p['heroId'] for p in history[mid]['players']
                            if (p['slot'] >= 128) == (kind == 'direAlly'))
            candidates = [k for k in g['lunarIds'] if g['targetBuild'] in allowed[k]]
            pairs.append(dict(mapId=mid, kind=kind, targetBuild=g['targetBuild'],
                              heroIds=heroes, possibleLunarIds=candidates))
        result[sid] = pairs
    return result


def covered(case, assigned, *, grant_pending):
    if case['missingTargetHeaders'] and not grant_pending:
        return False
    for gap in case['gaps']:
        if grant_pending and gap['otherUnverified']:
            continue
        version = gap['targetBuild']
        if not version or not any(assigned.get(k) == version for k in gap['lunarIds']):
            return False
    return True


def maximum(series, allowed, deficit, *, grant_pending=False):
    """Enumerate global assignments, with None meaning the source is unused."""
    ids = sorted(allowed)
    require(0 < len(ids) <= 5 and deficit > 0 and
            all(set(v) <= set(BUILDS) and len(v) == len(set(v)) for v in allowed.values()),
            'Unsupported assignment space')
    targets = [k for case in series.values() for k in case['mapIds']]
    require(len(targets) == len(set(targets)) and not set(targets).intersection(ids)
            and all(c['mapIds'] and c['gaps'] and all(g['mapId'] in c['mapIds'] and
                    set(g['lunarIds']) <= set(ids) for g in c['gaps']) for c in series.values()),
            'Invalid targets or sources')
    best, count, max_series, minimum = None, 0, 0, None
    for choice in product(*[[None, *allowed[k]] for k in ids]):
        count += 1
        assigned = {k: v for k, v in zip(ids, choice, strict=True) if v is not None}
        complete = sorted(s for s, case in series.items() if covered(case, assigned, grant_pending=grant_pending))
        n = sum(len(series[s]['mapIds']) for s in complete)
        max_series = max(max_series, len(complete))
        if n >= deficit and (minimum is None or len(assigned) < minimum):
            minimum = len(assigned)
        rank = (n, len(complete), -len(assigned))
        if best is None or rank > best[0]:
            best = (rank, dict(seriesIds=complete, assumedBuilds=assigned))
    return dict(assignmentsChecked=count, maxMaps=best[0][0], maxWholeSeries=max_series,
                exampleForMaxMaps=best[1], minimumSourcesForDeficit=minimum)


def build(provider=Path('../dotaanalitic/.tools')):
    guard = read_pinned(WORK/'guard.json', GUARD)
    for module in (previous, spectral):
        older = read_pinned(module.WORK/'guard.json', module.GUARD)
        require(guard['inventory'] == older['inventory'] and guard['revisions'] == older['revisions']
                and micros(module.SELECTED) < micros(guard['observedAt']), 'Review registry exposure')
    known = guard['inventory']
    report, archive, ctx, times, versions = rolling.reconstruct(provider)
    require(fingerprint(report) == rolling.REPORT_SHA, 'Changed rolling archive')
    packet = read_pinned(EVIDENCE/'s3-04-h3-1win-spectral.json', spectral.REPORT_SHA)
    groups = {sid: c['mapIds'] for sid, c in packet['series'].items()}
    require(len(groups) == 8 and packet['inputs']['parent'] == rolling.REPORT_SHA
            and all(exposed(known, sid, ids) for sid, ids in groups.items()),
            'Unknown target series')
    asgard.win.check_protected_groups(provider, ctx.baseline, load_sources(), groups)
    leads, siblings, _ = spectral.inventory(report, ctx, known, provider)
    old = read_pinned(spectral.WORK/'guard.json', spectral.GUARD)
    first = spectral.check_absence(sorted(leads), micros(old['observedAt']))
    drafts, lower = spectral.drafts(leads, siblings, ctx.games, first)
    cases = spectral.review_series(report, archive, ctx, drafts)
    verified = spectral.locate(cases, drafts, report['series'], lower)
    require(cases == packet['series'] and verified == packet['candidates'] and len(verified) == 5
            and all(m['leagueId'] == '19937' and m['isPro'] is None and m['serverBuild'] is None
                    and not m['replayLocatorAvailable'] for m in verified.values()), 'Changed Lunar evidence')
    maps = {k: drafts[k] for k in verified}
    series = requirements(packet, archive, ctx, times, versions, maps)
    hints = planning_bounds(ctx.games, versions)
    deficit = packet['remainingMaps']
    require(deficit == ctx.baseline['minimumMaps'] - packet['verifiedCommon']['maps'] == 4,
            'Changed calibration target')
    results = {}
    for name, limits in hints['windows'].items():
        allowed = options(maps, limits)
        results[name] = dict(possibleBuilds=allowed, lunarOnly=maximum(series, allowed, deficit),
                             grantAllPending=maximum(series, allowed, deficit, grant_pending=True))
    return dict(format='h3-1win-lunar-build-screen-v1', scope='hypothetical_pair_coverage_only',
                exposureObservedAt=guard['observedAt'], revisions=len(guard['revisions']),
                sourceMaps=verified, targetSeries=series, search=hints, simulations=results,
                extendedBlockingPairs=unresolved_pairs(series, results['extended']['possibleBuilds'], ctx.history),
                lookbackHours=packet['lookbackHours'], newProviderRequests=0,
                inputs=dict(spectral=spectral.REPORT_SHA, rolling=rolling.REPORT_SHA, guard=GUARD,
                            build6882Hint=opener.HINT, plan=PLAN[1],
                            playoff=rolling.PEER['h3-pc2-tier1-1win-playoffs-r1.json']),
                queueChanged=False, verifiedCommon=packet['verifiedCommon'], calibrationMapsAdded=0,
                remainingMaps=deficit, trainingPerformed=False, independentEvaluation=False,
                targetOutcomesIncluded=False, scoringPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(remainingMaps=result['remainingMaps'], sha256=REPORT_SHA)))
