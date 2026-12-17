"""Screen the last Spectral finish day against TI client archive dates. No draft or result requests."""
import argparse
from collections import Counter
from datetime import date, datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import digest, load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_spectral import check_groups
from review_h3_ewc_clocks import body
from review_h3_ewc_spectral import WORK as PREVIOUS, GUARD as PRIOR_GUARD, SELECTED as PRIOR_REVIEW
from review_h3_late_pilot_builds import read_pinned
import review_h3_calendar_coverage as calendar
import review_h3_ti_clock_screen as ti

WORK = Path('.tools/h3-ti-spectral')
GUARD = '9a355a7c849546f1f81eaf48bd13b5a435e179167428ff1f407bb3aec85640fb'
INDEX = 'c7f696c02fda8c44308605c0db222b23f4a8814417b8bb6a829d361bf796a9c4'
LOOKUP = '0ff55eae9b38c21c24e928e54b43624a8d33d7337f46443adff1913141afa963'
TIMES = 'd8e78e73e2684d824a1867a0d633d23ef54a5804a14fae9ba2d4214ea2548327'
SELECTED = '2026-12-17T22:33:51Z'
REPORT_SHA = '25930483117133515d55cdd7ebab3fa4a47ac57d74df76eff26647c9153fb4bd'
LEAGUES = ('19937', '20026')
FIELDS = 'id seriesId leagueId startDateTime durationSeconds'
SECOND = 10**6


def utc_day(second):
    return datetime.fromtimestamp(second, timezone.utc).date()


def select_groups(editions, games, lower):
    """A finish before the first search day rules out a start. Same-day finishes need exact times."""
    day = utc_day(lower // SECOND)
    groups, leads, earlier = {}, {}, Counter()
    for league in LEAGUES:
        for group in editions[league]['observedGroups']:
            sid, ids = group['seriesId'], group['mapIds']
            first, last = (date.fromisoformat(group[k]) for k in ('dateFrom', 'dateThrough'))
            require(first <= last, 'Reversed Spectral dates')
            missing = set(ids) - games.keys()
            if last < day:
                if first >= date(2026, 8, 6):
                    earlier[league] += len(missing)
                continue
            if not missing:
                continue
            require(sid != calendar.ASSIGNED and sid not in groups and len(ids) == len(set(ids))
                    and not missing.intersection(leads), 'Ambiguous or peer-owned group')
            groups[sid] = ids
            for mid in missing:
                leads[mid] = (league, sid, first, last)
    return groups, leads, earlier


def inventory(provider, known, archive, lower):
    page = read_pinned(calendar.WORK/'calendar.json', calendar.PAGE_SHA)
    _, games = calendar.calendar(calendar.explorer_rows(page, calendar.query()))
    pin = read_pinned(*calendar.MANIFEST)['receipts'][calendar.SUMMER]
    editions = read_pinned(calendar.CACHE/calendar.SUMMER, pin)['editions']
    frozen = read_pinned(EVIDENCE/'s3-04-h3-calendar-coverage.json', calendar.REPORT_SHA)
    require(frozen['inputs']['summer'] == pin and
            calendar.secondary_index(editions, games) == frozen['secondaryByFinish'], 'Changed Spectral groups')
    groups, leads, earlier = select_groups(editions, games, lower)
    require(len(groups) == 3 and sum(map(len, groups.values())) == len(leads) == 9
            and not set(leads).intersection(known['mapIds'])
            and not set(groups).intersection(known['openDotaSeriesIds']), 'Review source membership')
    targets = {sid: r['mapIds'] for sid, r in archive['series'].items()
               if r['status'] in {'needs_metadata', 'draft_gap', 'processing_gap', 'build_or_processing_gap'}}
    require(len(targets) == 26 and sum(map(len, targets.values())) == 67 and
            all(calendar.exposed(known, sid, ids) for sid, ids in targets.items()), 'Changed TI scope')
    splits = ti.protected_splits(provider, load_sources(), {*LEAGUES, ti.LEAGUE})
    baseline = read_pinned(EVIDENCE/'s3-04-h3-1win-calibration.json', ti.PARENT)['rows']
    splits['calibration'] = ({r['matchId'] for r in baseline}, {r['seriesKey'] for r in baseline})
    check_groups(groups, games, splits)
    check_groups(targets, games, splits)
    return groups, leads, earlier, targets, pin


def check_lookup(ids, observed):
    idx = read_pinned(WORK/'index.json', INDEX)
    page = read_pinned(WORK/'lookup.json', LOOKUP)
    query = f"""SELECT match_id::text,series_id::text,leagueid::text,start_time,duration,(count(*) over())::int AS total
FROM matches WHERE match_id IN ({','.join(ids)})
ORDER BY match_id LIMIT {len(ids)+1}"""
    data = json.loads(page['body'])
    require(idx['ids'] == ids and idx['found'] == [] and
            observed <= micros(idx['observedAt']) <= micros(page['fetchedAt']), 'Review shared map index')
    require(page['query'] == query and digest(page['body'].encode()) == page['sha256']
            and data['err'] is None and data['command'] == 'SELECT' and data['rowCount'] == 0
            and data['rows'] == [], 'Reconcile OpenDota times')
    return micros(page['fetchedAt'])


def read_times(receipt, leads, groups, since):
    data = body(receipt)
    fetched = micros(receipt['fetchedAt'])
    query = 'query H3Times { ' + ' '.join(f'm{k}:match(id:{k}) {{ {FIELDS} }}' for k in sorted(leads)) + ' }'
    require(receipt['url'] == 'https://api.stratz.com/graphql' and receipt['query'] == query
            and since <= fetched <= micros(SELECTED) and isinstance(data, dict)
            and not data.get('errors') and isinstance(data.get('data'), dict)
            and set(data['data']) == {'m'+k for k in leads}, 'Incomplete time lookup')
    require(leads and all(groups.values()) and {k for ids in groups.values() for k in ids} == leads.keys(),
            'Incomplete source groups')
    maps = {}
    for sid, ids in groups.items():
        end = 0
        for k in ids:
            league, series, first, last = leads[k]
            row = data['data']['m'+k]
            require(k not in maps and isinstance(row, dict) and set(row) == set(FIELDS.split())
                    and all(type(v) is int and v > 0 for v in row.values()) and sid == series
                    and (str(row['id']), str(row['leagueId']), str(row['seriesId'])) == (k, league, sid),
                    'Unbound STRATZ map')
            start = row['startDateTime']
            require(end < start, 'Overlapping or reversed maps')
            end = start + row['durationSeconds']
            require(end * SECOND <= fetched and first <= utc_day(end) <= last, 'Wrong Spectral finish day')
            maps[k] = dict(seriesId=sid, leagueId=league, startedAtUs=str(start * SECOND),
                           completedAtUs=str(end * SECOND), serverBuild=None, isPro=None)
    require(maps.keys() == leads.keys(), 'Partial series inventory')
    return maps


def search_start(windows, margin):
    return min(w['startUs'] for w in windows) - margin * 3600 * SECOND


def assess(maps, windows, margin):
    lower = search_start(windows, margin)
    # Version dates guide requests only. Never assign a build from a time or a finish day.
    possible = {k: sorted(ti.build_options(k, maps, {}, windows, margin)) for k in maps}
    return dict(searchFromInclusiveUs=str(lower), draftLookupIds=sorted(k for k in maps if possible[k]),
                secondsBeforeSearch={k: (lower - int(m['startedAtUs'])) // SECOND for k, m in maps.items()
                                     if int(m['startedAtUs']) < lower})


def build(provider=Path('../dotaanalitic/.tools')):
    guard = read_pinned(WORK/'guard.json', GUARD)
    previous = read_pinned(PREVIOUS/'guard.json', PRIOR_GUARD)
    observed = micros(guard['observedAt'])
    require(guard['inventory'] == previous['inventory'] and guard['revisions'] == previous['revisions']
            and micros(PRIOR_REVIEW) < observed < micros(SELECTED), 'Recheck exposure')
    archive = ti.build(provider)
    require(fingerprint(archive) == ti.REPORT_SHA, 'Changed TI archive')
    plan = read_pinned(*ti.PLAN)
    windows = ti.peer_inputs(plan)[0]['clientBuildWindows']
    require(set(archive['verifiedBuilds'].values()) <= {w['build'] for w in windows},
            'A verified build is outside the search plan')
    margins = [plan['searchMethod'][k] for k in ('baseMarginHours', 'extendedMarginHours')]
    lower = search_start(windows, max(margins))
    groups, leads, earlier, targets, pin = inventory(provider, guard['inventory'], archive, lower)
    receipt = read_pinned(WORK/'times.json', TIMES)
    maps = read_times(receipt, leads, groups, check_lookup(sorted(leads), observed))
    results = {str(h): assess(maps, windows, h) for h in margins}
    require(all(not r['draftLookupIds'] and len(r['secondsBeforeSearch']) == len(maps) for r in results.values()),
            'Review draft lookup scope before concluding the timing screen')
    return dict(format='h3-ti-spectral-start-screen-v1', scope='unregistered_start_time_lookup_only',
                selectedAt=SELECTED, exposureObservedAt=guard['observedAt'], revisions=len(guard['revisions']),
                stratzFetchedAt=receipt['fetchedAt'], sourceMaps=maps, sourceGroups=groups,
                finishDateOnlyFromAugust6=earlier, targetLeagueId=ti.LEAGUE, targetSeries=len(targets),
                targetMaps=sum(map(len, targets.values())), firstClientBuildHint=windows[0]['build'],
                firstClientTimeUs=str(windows[0]['startUs']), byMarginHours=results,
                archiveDatesUsedForPlanningOnly=True, openDotaRows=0, sharedMapEntries=0, requestedDrafts=0,
                inputs=dict(ti=ti.REPORT_SHA, plan=ti.PLAN[1], calendar=calendar.REPORT_SHA,
                            spectral=pin, guard=GUARD, explorer=LOOKUP, registryIndex=INDEX, stratz=TIMES),
                registeredMaps=0, queueChanged=False, verifiedCommon=archive['verifiedCommon'],
                calibrationMapsAdded=0, remainingMaps=archive['remainingMaps'], trainingPerformed=False,
                independentEvaluation=False, targetOutcomesIncluded=False, scoringPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(maps=len(result['sourceMaps']), drafts=result['requestedDrafts'], sha256=REPORT_SHA)))
