"""Audit missing EWC ally pairs in other leagues without downloading replays or reading new outcomes."""
import argparse
from collections import Counter
from itertools import combinations
import json
from pathlib import Path

from audit_h3_expansion import index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_series_requests import EVENTS
from review_h3_1win_clock_screen import check_draft
from review_h3_birmingham_build import HEROES
import review_h3_ewc_1119295 as july11
import review_h3_ewc_1121211 as july17
import review_h3_ewc_clock_screen as ewc
from review_h3_late_pilot_builds import read_pinned
from review_h3_ti_cross_6902_6903 import explorer_rows

WORK = Path('.tools/h3-ewc-cross-event')
LEAGUE = ewc.LEAGUE
GUARD_SHA = 'cd3cfa43b25520bd4fac95e6fe827425dc43f5c61aa3a7b43c86b8ffbb07f6a3'
PAGE_SHA = '59b08d1aab326e0875ad63a3f00a33b7cae59d96e8bda6a535f4959e88f8ad3e'
REPORT_SHA = 'f6ec5a750d04592d3bed373fcf4287c2585aff174d905a069379f72693880839'
TARGETS = {'1119018', '1119733', '1120911', '1121211', '1121968'}


def windows(archive, hints, history, margin):
    result = {}
    for sid, v in archive['series'].items():
        gaps = v.get('gapsWithoutLeadInExtendedWindow', [])
        if len(gaps) != 1:
            continue
        mid, kind = gaps[0]['mapId'], gaps[0]['kind']
        require(v['status'] == 'needs_metadata' and mid in v['mapIds'] and kind in ('radiantAlly', 'direAlly')
                and history[mid]['seriesId'] == sid, 'Unbound ally gap')
        check_draft(history[mid], mid)
        version, = ewc.build_options(mid, history, archive['verifiedBuilds'], hints, margin)
        hint, = [h for h in hints if h['build'] == version]
        start = hint['startUs'] // 10**6 - margin * 3600
        cutoff = int(v['cutoffAtUs']) // 10**6
        require(start < cutoff and cutoff * 10**6 == int(history[v['mapIds'][0]]['startedAtUs']),
                'Different first map cutoff')
        heroes = sorted(p['heroId'] for p in history[mid]['players']
                        if (p['slot'] >= 128) == (kind == 'direAlly'))
        result[sid] = dict(mapId=mid, kind=kind, heroIds=heroes, startInclusive=start, endExclusive=cutoff,
                           searchBuild=version, observedTargetBuild=archive['verifiedBuilds'].get(mid))
    require(result.keys() == TARGETS, 'Changed EWC targets')
    return result


def union_ranges(cases):
    ranges = []
    for lo, hi in sorted((v['startInclusive'], v['endExclusive']) for v in cases.values()):
        require(0 < lo < hi, 'Empty interval')
        if ranges and lo <= ranges[-1][1]:
            ranges[-1][1] = max(ranges[-1][1], hi)
        else:
            ranges.append([lo, hi])
    return ranges


def query(ranges):
    # Already archived EWC drafts only need a membership and timing cross-check.
    predicate = '\nOR '.join(f'(m.start_time>={lo} AND m.start_time<{hi})' for lo, hi in ranges)
    return f"""SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier,
array_agg(p.player_slot ORDER BY p.player_slot) FILTER (WHERE p.player_slot IS NOT NULL) AS slots,
array_agg(p.hero_id ORDER BY p.player_slot) FILTER (WHERE p.player_slot IS NOT NULL) AS heroes,
(count(*) over())::int AS total
FROM matches m LEFT JOIN leagues l ON l.leagueid=m.leagueid
LEFT JOIN player_matches p ON p.match_id=m.match_id AND m.leagueid<>{LEAGUE} AND m.lobby_type=1
WHERE m.leagueid>0 AND (
{predicate}
)
GROUP BY m.match_id,m.series_id,m.leagueid,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier
ORDER BY m.start_time,m.match_id LIMIT 501"""


def expected_controls(pages, history, meta, league_ids, ranges):
    def inside(t):
        return any(lo <= t < hi for lo, hi in ranges)

    expected, archived = {}, {}
    for page in pages:
        rows = explorer_rows(page, page['query'])
        require(rows and len(rows) == len({r['match_id'] for r in rows}), 'Missing or duplicate archived IDs')
        for row in rows:
            mid = row['match_id']
            if not inside(row['start_time']):
                continue
            require(row['leagueid'] == LEAGUE and row['slots'] == SLOTS, 'Changed archived league or slots')
            facts = (row['start_time'], row['duration'], row['series_id'])
            require(archived.setdefault(mid, (facts, row['heroes'])) == (facts, row['heroes']),
                    'Conflicting archived projection')
            expected[mid] = facts

    frozen = set()
    for mid, game in history.items():
        start = int(game['startedAtUs']) // 10**6
        if not inside(start) or game['isPro'] is not True:
            continue
        require(league_ids[meta[mid]['leagueId']] == LEAGUE, 'Review additional frozen league')
        facts = (start, int(game['completedAtUs']) // 10**6 - start, game['seriesId'])
        require(expected.setdefault(mid, facts) == facts, 'Different frozen timing or series')
        if mid in archived:
            heroes = [p['heroId'] for p in sorted(game['players'], key=lambda p: p['slot'])]
            require(heroes == archived[mid][1], 'Different frozen heroes')
        frozen.add(mid)
    return expected, set(archived), frozen


def reconcile(rows, expected, bracket, ranges):
    controls, external = {}, []
    require(len({r['match_id'] for r in rows}) == len(rows), 'Duplicate game in control')
    membership = {}
    for series in bracket['series_infos']:
        for mid in series['match_ids']:
            require(str(mid) not in membership, 'Duplicate bracket membership')
            membership[str(mid)] = str(series['series_id'])
    missing_series = {}
    for row in rows:
        mid, sid = row['match_id'], row['series_id']
        require(any(lo <= row['start_time'] < hi for lo, hi in ranges), 'Game outside query')
        if row['leagueid'] != LEAGUE:
            require(mid not in membership and mid not in expected, 'League identity conflict')
            external.append(row)
            continue
        facts = (row['start_time'], row['duration'], sid)
        require(mid in membership and expected.get(mid) == facts, 'Different control ID, series or timing')
        if sid is None:
            missing_series[mid] = membership[mid]
        else:
            require(sid == membership[mid], 'Conflicting Valve and provider series IDs')
        controls[mid] = row
    require(controls and controls.keys() == expected.keys(), 'Incomplete positive control')
    # A missing bracket opener has a known start even if OpenDota never indexed it.
    absent = {str(s['match_ids'][0]): str(s['series_id']) for s in bracket['series_infos']
              if any(lo <= s['start_time'] < hi for lo, hi in ranges) and str(s['match_ids'][0]) not in controls}
    return controls, external, dict(missingProviderSeries=missing_series, missingValveOpeners=absent)


def inspect_external(row, sid, case):
    """Report leads only. A matching pair does not establish exposure, build or source clocks."""
    require(row['leagueid'] != LEAGUE, 'Control is not an external draft')
    start, duration = row['start_time'], row['duration']
    end = case['endExclusive']
    if not case['startInclusive'] <= start < end:
        return 'outside_window'
    if type(duration) is not int or duration <= 0 or start + duration >= end:
        return 'not_finished_before_series'
    if not row['series_id'] or row['series_id'] == '0' or row['series_id'] == sid:
        return 'unverified_or_same_series'
    if row['tier'] not in ('premium', 'professional') or row['lobby_type'] != 1 or row['game_mode'] != 2:
        return 'unverified_pro_or_mode'
    slots, heroes = row['slots'], row['heroes']
    if (slots != SLOTS or not heroes or len(heroes) != 10 or
            not all(type(h) is int and h > 0 for h in heroes) or len(set(heroes)) != 10):
        return 'incomplete_draft'
    for dire in (False, True):
        allies = {h for slot, h in zip(slots, heroes, strict=True) if (slot >= 128) == dire}
        if len(allies.intersection(case['heroIds'])) >= 2:
            return 'needs_exposure_build_and_clocks'
    return 'no_pair'



def build(provider=Path('../dotaanalitic/.tools')):
    archive = read_pinned(EVIDENCE / 's3-04-h3-ewc-clock-screen.json', ewc.REPORT_SHA)
    guard = read_pinned(WORK / 'guard.json', GUARD_SHA)
    prior = read_pinned(ewc.WORK / 'guard.json', archive['inputs']['exposure'])
    require(guard['inventory'] == prior['inventory'] and guard['revisions'] == prior['revisions']
            and micros(guard['observedAt']) >= micros(prior['observedAt']), 'Review changed exposure')
    require(fingerprint(ewc.build(provider)) == ewc.REPORT_SHA, 'Changed EWC screen')
    margin = read_pinned(*ewc.PLAN)['searchMethod']['extendedMarginHours']
    src = load_sources()
    history = index(src['history']['maps'])
    cases = windows(archive, ewc.planning_windows(ewc.peer_reports()), history, margin)
    ranges = union_ranges(cases)
    week = 'pro-drafts-week.json'
    pins = [(ewc.FIRST / week, read_pinned(*ewc.SOURCES)['receipts'][week]),
            (july11.WORK / 'prior-48h.json', july11.SCAN), (july17.WORK / 'prior-96h.json', july17.PAGE)]
    pages = [read_pinned(path, sha) for path, sha in pins]
    league_ids = {v['leagueId']: v['providerLeagueId'] for v in read_pinned(*EVENTS)['events']}
    controls, cached, frozen = expected_controls(pages, history, index(src['meta']), league_ids, ranges)
    # This map has a separate, pinned detail receipt already verified by ewc.build.
    name = 'opendota-8892836635.json'
    opener_sha = read_pinned(*ewc.SOURCES)['receipts'][name]
    opener = read_pinned(ewc.FIRST / name, opener_sha)
    mid = str(opener['match_id'])
    require(mid == '8892836635' and str(opener['leagueid']) == LEAGUE and mid not in controls,
            'Changed standalone opener')
    controls[mid] = (opener['start_time'], opener['duration'], str(opener['series_id']))
    path, sha = ewc.BRACKETS[LEAGUE]
    bracket = read_pinned(provider / path, sha)
    fresh = read_pinned(WORK / 'leagues.json', PAGE_SHA)
    rows = explorer_rows(fresh, query(ranges))
    games, external, gaps = reconcile(rows, controls, bracket, ranges)
    require(gaps == dict(missingProviderSeries={'8889789755': '1118910'}, missingValveOpeners={'8891124284': '1119239'})
            and '1118910' in archive['outsidePeerArchive'] and '1119239' in archive['incompleteBracketRows'],
            'Review changed Valve coverage')
    starts = {str(v['series_id']): v['start_time'] for v in bracket['series_infos']}
    names = {h['id']: h['localized_name'] for h in read_pinned(*HEROES)['heroes']}
    for sid, case in cases.items():
        lo, hi = case['startInclusive'], case['endExclusive']
        control = {mid for mid, row in games.items() if lo <= row['start_time'] < hi}
        require(control, 'No positive control for target')
        counts = Counter(inspect_external(row, sid, case) for row in external)
        counts.pop('outside_window', None)
        case.update(heroes=[names[h] for h in case['heroIds']], possibleAllyPairs=len(set(combinations(case['heroIds'], 2))),
                    controlMaps=len(control), externalMaps=sum(counts.values()), reasons=counts,
                    missingSeriesIds=sorted(control & gaps['missingProviderSeries'].keys()),
                    missingOpeners=sorted(mid for mid, key in gaps['missingValveOpeners'].items() if lo <= starts[key] < hi),
                    status=archive['series'][sid]['status'])
    return dict(format='h3-ewc-cross-event-v1', scope='retrospective_ally_pair_search_only',
                inputs=dict(archive=ewc.REPORT_SHA, bracket=sha, catalogue=HEROES[1], events=EVENTS[1],
                            exposure=GUARD_SHA, observedAt=guard['observedAt'], revisions=len(guard['revisions']),
                            explorer=PAGE_SHA, fetchedAt=fresh['fetchedAt'], standaloneOpener=opener_sha,
                            previousPages={p.name: dict(sha256=h, fetchedAt=v['fetchedAt'])
                                           for (p, h), v in zip(pins, pages, strict=True)}),
                series=cases, ranges=ranges, marginHours=margin, scopeFilter='all_positive_league_ids',
                distinctControlMaps=len(games), frozenControlMaps=len(frozen), priorPageControlMaps=len(cached),
                overlappingControls=len(frozen & cached), standaloneControlIds=[str(opener['match_id'])],
                controlIds=sorted(games), distinctExternalMaps=len(external), discrepancies=gaps,
                completeProviderCoverageEstablished=False, archiveDatesUsedForPlanningOnly=True,
                replayReviewIds=[], calibrationMapsAdded=0, verifiedCommon=archive['verifiedCommon'],
                remainingMaps=archive['remainingMaps'], targetOutcomesIncluded=False, scoringPerformed=False,
                independentEvaluation=False, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected cross-event revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(externalMaps=result['distinctExternalMaps'], sha256=REPORT_SHA)))
