"""One calendar pass for unresolved H3 series. Offline planning only, without target outcomes."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_series_requests import EVENTS
from review_h3_1win_clock_screen import SIDES, screen
from review_h3_birmingham_build import pair_coverage
from review_h3_ewc_clocks import processed_before
from review_h3_late_pilot_builds import read_pinned
import review_h3_ewc_clock_screen as ewc
import review_h3_ewc_cross_event as july
import review_h3_ti_clock_screen as ti
import review_h3_ti_cross_6902_6903 as august

WORK = Path('.tools/h3-joint-calendar')
GUARD_SHA = '456c81e517bda3a60d72b8b552b70d5d9df0ff17cc8e5cecb28b4a12d8849316'
PAGE_SHA = '28319388c4fb2d78568d7e9709b16c3feb99a95f7157235b7db3973d8b674b9f'
REPORT_SHA = '4762516093de3efe5cd7da5b255075cfdd94b30bb055d4102c84e9c726816f62'
SECOND = 10**6
LEAGUES = (ewc.LEAGUE, ti.LEAGUE)


def subtract_ranges(ranges, covered):
    """Half-open start times. Subtract only previously screened all-league intervals."""
    result = ranges
    for start, end in covered:
        require(start < end, 'Invalid cached interval')
        result = [[left, right] for lo, hi in result
                  for left, right in ((lo, min(hi, start)), (max(lo, end), hi)) if left < right]
    return result


def query(ranges):
    require(ranges and all(type(lo) is int and type(hi) is int and 0 < lo < hi for lo, hi in ranges),
            'Invalid calendar request')
    return july.query(ranges).replace(f'm.leagueid<>{ewc.LEAGUE}', f"m.leagueid NOT IN ({','.join(LEAGUES)})")


def prepare(archive, earlier, pool, hints, margin, known, expected):
    targets = {s: row for s, row in archive['series'].items()
               if row['status'] == 'needs_metadata' and s not in earlier['series']}
    require(len(targets) == expected and earlier['series'].keys() <= archive['series'].keys()
            and not earlier['distinctExternalMaps']
            and not earlier['replayReviewIds'], 'Review previous searches')
    builds = archive['verifiedBuilds']
    options = {k: ti.build_options(k, pool, builds, hints, margin) for k in pool}
    starts = {v['build']: v['startUs'] // SECOND - margin * 3600 for v in hints}
    cases = {}
    for sid, row in targets.items():
        ids = row['mapIds']
        require(sid != ewc.ASSIGNED and ewc.exposed(known, sid, ids) and all(options[m] for m in ids),
                'Unexpected ownership, exposure or missing build hints')
        versions = set.union(*(options[m] for m in ids))
        cutoff = int(row['cutoffAtUs'])
        require(cutoff == int(pool[ids[0]]['startedAtUs']) and cutoff % SECOND == 0,
                'Wrong first map boundary')
        cases[sid] = dict(startInclusive=min(starts[b] for b in versions), endExclusive=cutoff // SECOND)
    ranges = july.union_ranges(cases)
    return dict(pool=pool, options=options, hints=hints, archive=archive, cases=cases, ranges=ranges,
                cached=earlier['ranges'], pending=subtract_ranges(ranges, earlier['ranges']))


def inputs(provider):
    guard = read_pinned(WORK / 'guard.json', GUARD_SHA)
    prior = read_pinned(july.WORK / 'guard.json', july.GUARD_SHA)
    require(guard['inventory'] == prior['inventory'] and guard['revisions'] == prior['revisions']
            and micros(guard['observedAt']) >= micros(prior['observedAt']), 'Changed exposure')
    # Re-run the archived membership, source and previous calendar checks before reusing them.
    july_report, aug_report = july.build(provider), august.build()
    require(fingerprint(july_report) == july.REPORT_SHA and fingerprint(aug_report) == august.REPORT_SHA
            and fingerprint(ti.build(provider)) == ti.REPORT_SHA, 'Changed archive')
    e = read_pinned(EVIDENCE / 's3-04-h3-ewc-clock-screen.json', ewc.REPORT_SHA)
    t = read_pinned(EVIDENCE / 's3-04-h3-ti-clock-screen.json', ti.REPORT_SHA)
    plan = read_pinned(*ewc.PLAN)
    margin = plan['searchMethod']['extendedMarginHours']
    require(margin == july_report['marginHours'] == aug_report['window']['marginHours']
            and e['verifiedCommon'] == t['verifiedCommon'] and t['remainingMaps'] == e['remainingMaps'],
            'Changed planning policy or calibration')
    src = load_sources()
    history = index(src['history']['maps'])
    groups = {sid: dict(maps=v['mapIds'], start=int(v['cutoffAtUs']) // SECOND) for sid, v in e['series'].items()}
    held = {sid: v['status'] for sid, v in e['series'].items()
            if v['status'] in {'peer_owned', 'unconfirmed_exposure', 'previous_study', 'outside_mode'}}
    receipts = read_pinned(*ewc.SOURCES)['receipts']

    def raw(name):
        return read_pinned(ewc.FIRST / name, receipts[name])

    e_pool, _ = ewc.drafts(groups, held, history, raw('pro-drafts-week.json'), raw('opendota-8892836635.json'))
    t_pool = {}
    for sid, row in t['series'].items():
        if row['status'] == 'previous_study':
            continue
        for mid in row['mapIds']:
            game = history[mid]
            require(game['seriesId'] == sid, 'Unbound TI draft')
            t_pool[mid] = dict(matchId=mid, seriesId=sid, leagueId=ti.LEAGUE, isPro=game['isPro'],
                               startedAtUs=game['startedAtUs'], completedAtUs=game['completedAtUs'],
                               players=[dict(slot=p['slot'], heroId=p['heroId']) for p in game['players']])
    window = aug_report['window']
    cached = dict(series=aug_report['series'], replayReviewIds=aug_report['replayReviewIds'],
                  distinctExternalMaps=aug_report['openDota']['externalDrafts'],
                  ranges=[[window['startInclusive'], window['endExclusive']]])
    known = guard['inventory']
    events = {
        ewc.LEAGUE: prepare(e, july_report, e_pool, ewc.planning_windows(ewc.peer_reports()), margin, known, 18),
        ti.LEAGUE: prepare(t, cached, t_pool, ti.peer_inputs(plan)[0]['clientBuildWindows'], margin, known, 12),
    }
    require(e_pool.keys().isdisjoint(t_pool) and events[ewc.LEAGUE]['cases'].keys().isdisjoint(events[ti.LEAGUE]['cases']),
            'Overlapping calendars')
    return events, src, guard, margin


def inside(start, windows):
    return any(lo <= start < hi for lo, hi in windows)


def control_index(events, src, provider):
    leagues = {row['leagueId']: row['providerLeagueId'] for row in read_pinned(*EVENTS)['events']}
    meta = index(src['meta'])
    expected, membership = {}, {}
    for league, event in events.items():
        path, sha = ti.BRACKETS[league]
        bracket = read_pinned(provider / path, sha)
        for series in bracket['series_infos']:
            for mid in series['match_ids']:
                require(str(mid) not in membership, 'Repeated bracket map')
                membership[str(mid)] = (league, str(series['series_id']))
        for records, frozen in ((src['history']['maps'], True), (event['pool'].values(), False)):
            for game in records:
                start = int(game['startedAtUs']) // SECOND
                if not inside(start, event['pending']) or game['isPro'] is not True:
                    continue
                mid = game['matchId']
                source_league = leagues[meta[mid]['leagueId']] if frozen else game['leagueId']
                facts = (source_league, game['seriesId'], start, int(game['completedAtUs']) // SECOND - start)
                require(source_league == league and expected.setdefault(mid, facts) == facts, 'Conflicting archive')
        require(all(str(s['match_ids'][0]) in expected for s in bracket['series_infos']
                    if inside(s['start_time'], event['pending'])), 'Unaccounted bracket opener')
    return expected, membership


def reconcile(rows, expected, membership, ranges):
    controls, external, missing = set(), [], {}
    require(len(rows) == len({row['match_id'] for row in rows}), 'Duplicate calendar ID')
    series = {s for _, s in membership.values()}
    for row in rows:
        mid, sid, league = row['match_id'], row['series_id'], row['leagueid']
        require(inside(row['start_time'], ranges), 'Game outside search')
        if league not in LEAGUES:
            require(mid not in expected and mid not in membership and sid not in series, 'External ID conflict')
            external.append(row)
            continue
        require(mid in membership and membership[mid][0] == league and not row['slots'] and not row['heroes']
                and expected.get(mid) == (league, sid, row['start_time'], row['duration']),
                'Different control league, series or timing')
        if sid is None:
            missing[mid] = membership[mid][1]
        else:
            require(sid == membership[mid][1], 'Different Valve series')
        controls.add(mid)
    require(controls and controls == expected.keys(), 'Incomplete calendar controls')
    return external, missing


def projection(row):
    """Metadata for a hypothetical lead only. No account data, labels or admission."""
    require(row['leagueid'] not in LEAGUES and row['tier'] in ('professional', 'premium')
            and row['lobby_type'] == 1 and row['game_mode'] == 2 and row['slots'] == SLOTS
            and all(isinstance(row[k], str) and row[k].isdigit() and int(row[k]) > 0
                    for k in ('leagueid', 'match_id', 'series_id'))
            and type(row['duration']) is int and row['duration'] > 0
            and type(row['start_time']) is int and row['start_time'] > 0
            and row['heroes'] and len(row['heroes']) == len(set(row['heroes'])) == 10
            and all(type(h) is int and h > 0 for h in row['heroes']), 'Review unverified external draft')
    return dict(matchId=row['match_id'], seriesId=row['series_id'], leagueId=row['leagueid'],
                startedAtUs=str(row['start_time'] * SECOND),
                completedAtUs=str((row['start_time'] + row['duration']) * SECOND),
                players=[dict(slot=s, heroId=h) for s, h in zip(SLOTS, row['heroes'], strict=True)])


def alternatives(target, cutoff, pool, options, clocks, extra):
    """Try one build per target map. Never combine evidence from incompatible versions."""
    oldest = int(target['startedAtUs']) - 90 * 86400 * SECOND
    versions = sorted(options[target['matchId']])
    require(versions, 'No build hints')
    gaps = {b: set(SIDES) for b in versions}
    hits = {b: {} for b in versions}
    for mid, game in pool.items():
        if (game['seriesId'] == target['seriesId'] or int(game['completedAtUs']) >= cutoff
                or int(game['startedAtUs']) < oldest or
                (mid in clocks and not processed_before(clocks[mid], cutoff))):
            continue
        builds = options[mid].intersection(versions)
        if not builds:
            continue
        pairs = {tag for tag, count in pair_coverage([game], target).items() if count}
        for build in builds:
            if mid in extra:
                if pairs:
                    hits[build][mid] = sorted(pairs)
            else:
                gaps[build] -= pairs
    return {b: dict(archiveGaps=sorted(gaps[b]), externalMatches=hits[b],
                    remaining=sorted(gaps[b].difference(*hits[b].values()))) for b in versions}


def assess(event, external, margin):
    archive = event['archive']
    base, options = event['pool'], event['options'].copy()
    require(base.keys().isdisjoint(external), 'Repeated draft in external calendar')
    pool = {**base, **external}
    clocks, builds = archive['processing'], archive['verifiedBuilds']
    for mid in external:
        options[mid] = ti.build_options(mid, pool, {}, event['hints'], margin)
    decisions = {}
    for sid, case in event['cases'].items():
        row = archive['series'][sid]
        ids = row['mapIds']
        audit = screen(base, sid, ids, clocks, builds, best_of=row['bestOf'], require_build=True, include_gaps=True)
        require(audit['status'] == row['status'] == 'needs_metadata'
                and audit['cutoffAtUs'] == row['cutoffAtUs'], 'Archive screening drift')
        cutoff = int(row['cutoffAtUs'])
        leads = {k: alternatives(base[k], cutoff, pool, options, clocks, external) for k in ids}

        def deficit(key):
            return sum(min(len(item[key]) for item in choices.values()) for choices in leads.values())

        before, after = deficit('archiveGaps'), deficit('remaining')
        require(before > 0 and (after == 0) == ti.possible_pairs(pool, ids, builds, clocks, event['hints'], margin),
                'Unexpected whole-series coverage')
        if 'gapsWithoutLeadInExtendedWindow' in row:
            missing = {(k, tag) for k, choices in leads.items() for tag in SIDES
                       if all(tag in item['archiveGaps'] for item in choices.values())}
            require(missing == {(v['mapId'], v['kind']) for v in row['gapsWithoutLeadInExtendedWindow']},
                    'Changed EWC gap set')
        decisions[sid] = dict(**case, leagueId=row['leagueId'], bestOf=row['bestOf'], mapIds=ids,
                              status=row['status'], cutoffAtUs=row['cutoffAtUs'],
                              fullyCached=not subtract_ranges([[case['startInclusive'], case['endExclusive']]],
                                                              event['cached']),
                              observedTargetBuilds={k: builds.get(k) for k in ids}, byBuild=leads,
                              verifiedConditions=len(ids) * len(SIDES) - len(audit['gaps']),
                              minimumGapsBefore=before, minimumGapsWithExternal=after)
    return decisions


def build(provider=Path('../dotaanalitic/.tools')):
    events, src, guard, margin = inputs(provider)
    ranges = [interval for event in events.values() for interval in event['pending']]
    require(all(a[1] <= b[0] for a, b in zip(ranges, ranges[1:])), 'Overlapping requests')
    page = read_pinned(WORK / 'calendar.json', PAGE_SHA)
    rows = august.explorer_rows(page, query(ranges))
    expected, membership = control_index(events, src, provider)
    extra, missing = reconcile(rows, expected, membership, ranges)
    require(missing == {'8955197224': '1132142'} and '1132142' not in events[ti.LEAGUE]['archive']['series'],
            'Review TI series membership')
    require(micros(page['fetchedAt']) >= micros(guard['observedAt']), 'Stale calendar')
    external = {r['match_id']: projection(r) for r in extra}
    splits = ti.protected_splits(provider, src, {g['leagueId'] for g in external.values()})
    known = guard['inventory']
    require(all(not ti.memberships(splits, g['seriesId'], [mid]) for mid, g in external.items()),
            'Protected external history')
    summary, decisions = {}, {}
    for league, event in events.items():
        subset = {k: g for k, g in external.items() if inside(int(g['startedAtUs']) // SECOND, event['ranges'])}
        cases = assess(event, subset, margin)
        decisions.update(cases)
        summary[league] = dict(series=len(cases), maps=sum(len(r['mapIds']) for r in cases.values()),
                               historyMaps=len(event['pool']), ranges=event['ranges'],
                               cachedRanges=event['cached'], requestedRanges=event['pending'],
                               fullyCachedSeries=sum(r['fullyCached'] for r in cases.values()),
                               controlIds=sorted(k for k, facts in expected.items() if facts[0] == league),
                               externalIds=sorted(subset),
                               verifiedConditions=sum(r['verifiedConditions'] for r in cases.values()),
                               minimumGapsBefore=sum(r['minimumGapsBefore'] for r in cases.values()),
                               minimumGapsWithExternal=sum(r['minimumGapsWithExternal'] for r in cases.values()))
    leads = sorted(s for s, r in decisions.items() if r['minimumGapsWithExternal'] == 0)
    return dict(format='h3-joint-calendar-v1', scope='retrospective_metadata_planning_only',
                inputs=dict(ewc=ewc.REPORT_SHA, ti=ti.REPORT_SHA, july=july.REPORT_SHA, august=august.REPORT_SHA,
                            plan=ewc.PLAN[1], events=EVENTS[1], exposure=GUARD_SHA, observedAt=guard['observedAt'],
                            revisions=len(guard['revisions']), calendar=PAGE_SHA, fetchedAt=page['fetchedAt']),
                series=decisions, leagues=summary, marginHours=margin, archiveDatesUsedForPlanningOnly=True,
                calendarRows=len(rows), scopeFilter='all_positive_league_ids', missingProviderSeries=missing,
                rowsPerRequestedRange=[sum(lo <= r['start_time'] < hi for r in rows) for lo, hi in ranges],
                completeProviderCoverageEstablished=False,
                externalDrafts={mid: dict(**g, registeredMap=mid in known['mapIds'],
                                          registeredSeries=g['seriesId'] in known['openDotaSeriesIds'],
                                          usedForCalibration=False) for mid, g in external.items()},
                externalBuildsAndClocksVerified=False, wholeSeriesLeads=leads, replayReviewIds=[],
                calibrationMapsAdded=0, verifiedCommon=events[ewc.LEAGUE]['archive']['verifiedCommon'],
                remainingMaps=events[ewc.LEAGUE]['archive']['remainingMaps'], targetOutcomesIncluded=False,
                scoringPerformed=False, independentEvaluation=False, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected calendar revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(series=len(result['series']), leads=result['wholeSeriesLeads'], sha256=REPORT_SHA)))
