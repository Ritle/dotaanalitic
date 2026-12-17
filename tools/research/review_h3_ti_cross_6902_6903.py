"""Audit external pro draft coverage for four TI series. Offline, metadata only."""
import argparse
from collections import Counter
import json
from pathlib import Path

from audit_h3_expansion import digest, index, load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_clock_screen import SIDES, screen
from review_h3_ewc_clocks import body
from review_h3_late_pilot_builds import read_pinned
from review_h3_ti_clock_screen import (
    GUARD, LEAGUE, PLAN, REPORT_SHA as ARCHIVE_SHA, build_options, peer_inputs,
)

WORK = Path('.tools/h3-ti-cross-6902-6903')
TARGETS = {'1130534': '6902', '1130669': '6902', '1130950': '6903', '1130974': '6903'}
REPORT_SHA = '07421424f08f39554ce95b6de3406c5cc8edbde32f62146f07eb06140cb3af40'
RECEIPTS = {
    'coverage.json': '6baf19d5939237ca6e97164d4072f6f3405f77c9c5e2ce094746ef29264a9e2c',
    'earlier.json': 'c228081bf6c1cf5dbd2d9adfaa5b03ff74a6a9617b481ea7a0af7f455f10d4de',
    'guard.json': '202ad4928d77386c18a98f00d1cd1f7b45cc5ab087d1cc7af5361bcb01ec0b6e',
    'stratz-activity.json': '4a0a590dd72d9393667b71d20aa8d45328e39ccf5d26bab317cad775a3454051',
    'stratz-pro.json': 'beb53abd7d3c3b67999ff2db1c4d6625b7ff3acb2bfc4cec34d24e480508ed83',
    'stratz-window.json': '18e216d2c81269657b7c40e2b04c04c5265939aad8e6014cca7ca96365422274'
}


def explorer_queries(start, end):
    return {
        'earlier.json': f"""SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier,l.name AS league_name,
array_agg(p.player_slot ORDER BY p.player_slot) AS slots,array_agg(p.hero_id ORDER BY p.player_slot) AS heroes,
(count(*) over())::int AS total
FROM matches m JOIN leagues l ON l.leagueid=m.leagueid LEFT JOIN player_matches p ON p.match_id=m.match_id
WHERE m.start_time>={start} AND m.start_time<{end} AND m.duration>0 AND m.start_time+m.duration<{end}
AND m.lobby_type=1 AND l.tier IN ('premium','professional') AND m.leagueid<>{LEAGUE}
GROUP BY m.match_id,m.series_id,m.leagueid,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier,l.name
ORDER BY m.start_time,m.match_id LIMIT 500""",
        'coverage.json': f"""SELECT m.leagueid::text,l.tier,l.name AS league_name,m.lobby_type,m.game_mode,
count(*)::int AS archived,count(*) FILTER (WHERE m.start_time>={start})::int AS started,
count(*) FILTER (WHERE m.start_time>={start} AND m.duration>0 AND m.start_time+m.duration<{end})::int AS finished,
max(m.start_time) FILTER (WHERE m.start_time<{start}) AS last_before,
array_agg(m.match_id::text ORDER BY m.start_time,m.match_id) FILTER (WHERE m.leagueid={LEAGUE} AND m.start_time>={start} AND m.duration>0 AND m.start_time+m.duration<{end}) AS ti_ids,
(count(*) over())::int AS total
FROM matches m LEFT JOIN leagues l ON l.leagueid=m.leagueid
WHERE m.start_time>={start - 72 * 3600} AND m.start_time<{end} AND m.leagueid>0
GROUP BY m.leagueid,l.tier,l.name,m.lobby_type,m.game_mode
ORDER BY m.leagueid,m.lobby_type,m.game_mode LIMIT 500""",
    }


def explorer_rows(receipt, query):
    require(receipt['query'] == query and digest(receipt['body'].encode()) == receipt['sha256'],
            'Different Explorer query or response')
    data = json.loads(receipt['body'])
    rows = data['rows']
    require(data['command'] == 'SELECT' and data['err'] is None and data['rowCount'] == len(rows)
            and all(row['total'] == len(rows) for row in rows), 'Incomplete Explorer result')
    return rows


def check_window(pages, expected_ids, start, end):
    """Only certify an empty external search with a populated, exact positive control."""
    queries = explorer_queries(start, end)
    candidates, controls = [explorer_rows(pages[k], q) for k, q in queries.items()]
    require(not candidates, 'External drafts found, review identities, builds and clocks')
    ids, other = [], []
    for row in controls:
        require(0 <= row['finished'] <= row['started'] <= row['archived']
                and (row['last_before'] is None or start - 72 * 3600 <= row['last_before'] < start),
                'Invalid coverage counts or time bounds')
        if row['leagueid'] == LEAGUE:
            require(row['started'] == row['finished'] == len(row['ti_ids'] or []),
                    'Partial TI control')
            ids.extend(row['ti_ids'] or [])
        else:
            require(row['started'] == 0 and not row['ti_ids'] and row['last_before'] is not None,
                    'Other league in unfiltered control, review coverage')
            other.append(dict(leagueId=row['leagueid'], lastStartBefore=row['last_before'],
                              archived=row['archived']))
    require(expected_ids and set(ids) == expected_ids and len(ids) == len(expected_ids),
            'Missing, duplicate or unexpected TI control games')
    return dict(externalDrafts=len(candidates), controlMapIds=sorted(ids), priorGroups=other,
                widerStart=start - 72 * 3600, controlScope='positive_league_id_all_tiers_and_lobbies')


def stratz_control(pages, anchor):
    # The snapshot hashes pin all three GraphQL queries. A league search is not a map index.
    def data(name):
        receipt = pages['stratz-' + name + '.json']
        response = body(receipt)
        require(receipt['url'] == 'https://api.stratz.com/graphql' and not response.get('errors'),
                'Incomplete STRATZ response')
        return response['data']

    general, pro, activity = map(data, ('window', 'pro', 'activity'))
    ids = {x['id'] for x in pro['leagues']}
    require(pro['anchor'] == dict(id=int(anchor['matchId']), leagueId=int(LEAGUE),
                                  startDateTime=int(anchor['startedAtUs']) // 10**6),
            'Different STRATZ anchor')
    require(general['anchor'] is None and not pro['known'] and int(LEAGUE) not in ids
            and 0 < len(ids) == len(pro['leagues']) == len(activity['leagues'])
            and ids == {x['id'] for x in activity['leagues']}
            and all(x['matches'] == [] for x in activity['leagues']), 'Review changed league coverage')
    return dict(status='missing_known_league', anchorMapId=anchor['matchId'], independentCoverage=False,
                firstPageSize=len(general['leagues']), proLeagueIds=sorted(map(str, ids)),
                leaguesWithActivity=0)


def diagnose(pool, sid, ids, clocks, builds, windows, margin):
    result = screen(pool, sid, ids, clocks, builds, require_build=True, include_gaps=True)
    require(all(builds.get(k) for k in ids), 'Missing target build')
    gaps = []
    for gap in result.pop('gaps'):
        target = gap['mapId']
        feasible = [k for k in gap['unverified']
                    if builds[target] in build_options(k, pool, builds, windows, margin)]
        same = [k for k in feasible if k in builds]
        gaps.append(dict(mapId=target, kind=gap['kind'], needsClockOnly=same,
                         needsBuildCheck=[k for k in feasible if k not in builds],
                         reason='clock_only' if same else 'build_unverified' if feasible else 'no_lead_in_window'))
    return dict(mapIds=ids, cutoffAtUs=result['cutoffAtUs'], status=result['status'],
                required=len(ids) * len(SIDES), verified=len(ids) * len(SIDES) - len(gaps),
                gaps=gaps, gapCounts=Counter(g['reason'] for g in gaps))


def build():
    archive = read_pinned(EVIDENCE / 's3-04-h3-ti-clock-screen.json', ARCHIVE_SHA)
    plan = read_pinned(*PLAN)
    peer, _ = peer_inputs(plan)
    pages = {name: read_pinned(WORK / name, sha) for name, sha in RECEIPTS.items()}
    guard = pages.pop('guard.json')
    require(guard['inventory'] == read_pinned(*GUARD)['inventory']
            and digest(canonical(guard['revisions']).rstrip()) == plan['exposure']['revisionListSha256']
            and micros(guard['observedAt']) >= micros(archive['inputs']['observedAt']),
            'Changed exposure or stale guard')
    series, builds = archive['series'], archive['verifiedBuilds']
    margin = plan['searchMethod']['extendedMarginHours']
    windows = [v for v in peer['clientBuildWindows'] if v['build'] in TARGETS.values()]
    require(margin == 8 and {v['build'] for v in windows} == set(TARGETS.values()), 'Changed planning hints')
    start = min(v['startUs'] for v in windows) // 10**6 - margin * 3600
    end = max(int(series[s]['cutoffAtUs']) for s in TARGETS) // 10**6
    source = index(load_sources()['history']['maps'])
    expected, pool = set(), {}
    for sid, row in series.items():
        for mid in row['mapIds']:
            m = source[mid]
            require(m['seriesId'] == sid and m['isPro'] is True, 'Archive membership changed')
            if start * 10**6 <= int(m['startedAtUs']) < end * 10**6:
                expected.add(mid)
            if row['status'] != 'previous_study':
                pool[mid] = dict(matchId=mid, seriesId=sid, leagueId=LEAGUE, isPro=True,
                                 startedAtUs=m['startedAtUs'], completedAtUs=m['completedAtUs'],
                                 players=[dict(slot=p['slot'], heroId=p['heroId']) for p in m['players']])
    control = check_window(pages, expected, start, end)
    anchor = pool[series['1130534']['mapIds'][0]]
    cross_check = stratz_control(pages, anchor)
    results = {}
    for sid, build_id in TARGETS.items():
        row = series[sid]
        review = diagnose(pool, sid, row['mapIds'], archive['processing'], builds, windows, margin)
        require(review['status'] == row['status'] == 'needs_metadata' and row['bestOf'] == 3
                and review['cutoffAtUs'] == row['cutoffAtUs']
                and all(builds[k] == build_id for k in row['mapIds'])
                and review['gapCounts']['no_lead_in_window'] > 0, 'Revisit series eligibility')
        results[sid] = dict(build=build_id, **review)
    return dict(format='h3-ti-cross-6902-6903-v1', scope='retrospective_planning_only',
                inputs=dict(archive=ARCHIVE_SHA, plan=PLAN[1], receipts=RECEIPTS,
                            observedAt=guard['observedAt'], revisions=len(guard['revisions']),
                            fetchedAt={k: p['fetchedAt'] for k, p in pages.items()}),
                window=dict(startInclusive=start, endExclusive=end, marginHours=margin),
                openDota=control, stratz=cross_check, series=results, historyPoolSize=len(pool),
                verifiedCommon=archive['verifiedCommon'], remainingMaps=archive['remainingMaps'],
                replayReviewIds=[], calibrationMapsAdded=0, targetOutcomesIncluded=False,
                liveIndependentClaimsVerified=False, independentEvaluation=False,
                scoringPerformed=False, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected cross-event report')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(externalDrafts=result['openDota']['externalDrafts'], sha256=REPORT_SHA)))
