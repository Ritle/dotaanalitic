"""Replay both 1126732 H2 inputs and audit the earlier draft pool without scoring."""
import argparse
from collections import Counter
import json
from pathlib import Path
import subprocess

from audit_h3_expansion import PINS, digest, index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_essence_ii import REPLAY_PINS as ESSENCE_HEADERS
from review_h3_birmingham_build import pair_coverage
from review_h3_late_pilot_builds import read_pinned
import review_h3_1win_1127656 as prior
import review_h3_1win_calibration as win
import review_h3_1win_clock_screen as clocks
import review_h3_calendar_coverage as calendar

WORK = Path('.tools/h3-1win-1126732')
SID, IDS = '1126732', ['8925659440', '8925788830']
CUTOFF, SELECTED = 1785669809, '2026-12-17T20:53:00Z'
GUARD = '1964d4b3f812ae7d6d4cf7c72942516d8730e2b846796253188d5a007308f7ec'
EARLIER = '6bd0cd5e576c019122e0e84d1d18871dcfe1d0ae6a92057eadc5b4803893615c'
HINT = '2e0f7ed921640da1235905bbd69c3be9542e2fa26e465618ccf19fb1a01253bb'
PILOT = 'ff873855163c4beed1210e7ddd309c8a0ab339ce6be43b2aeac99ccc70c84943'
REPORT_SHA = '08011851950647de48485f9b7c7ce65de5d07c548a8ff81137b80bf030c0770a'


def earlier_query(ids):
    require(ids and len(ids) == len(set(ids)) <= 23 and all(calendar.positive(i) for i in ids),
            'Invalid missing map IDs')
    return f"""SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier,
array_agg(p.player_slot ORDER BY p.player_slot) AS slots,array_agg(p.hero_id ORDER BY p.player_slot) AS heroes,
(count(*) over())::int AS total
FROM matches m JOIN leagues l ON l.leagueid=m.leagueid LEFT JOIN player_matches p ON p.match_id=m.match_id
WHERE m.match_id IN ({','.join(sorted(ids))}) AND m.start_time+m.duration<{CUTOFF}
AND m.lobby_type=1 AND m.game_mode=2 AND l.tier IN ('premium','professional') AND m.series_id<>{SID}
GROUP BY m.match_id,m.series_id,m.leagueid,m.start_time,m.duration,m.game_mode,m.lobby_type,l.tier
ORDER BY m.start_time,m.match_id LIMIT 24"""


def history_calendar(leagues, games):
    return {mid: g for mid, g in games.items()
            if CUTOFF-96*3600 <= g['start'] < g['end'] < CUTOFF and g['series'] != SID
            and (g['lobby'], g['mode']) == (1, 2) and leagues[g['league']]['tier'] in ('professional', 'premium')}


def validate_game(mid, m, game):
    clocks.check_draft(m, mid)
    require(calendar.positive(game['series']) and m['seriesId'] == game['series']
            and m['leagueId'] == game['league'] and int(m['startedAtUs']) == game['start'] * 10**6
            and int(m['completedAtUs']) == game['end'] * 10**6, 'Calendar or series conflict')


def history_pool(leagues, games, history, archive, supplement):
    """Use only slot/hero projections, even when a frozen source contains more fields."""
    expected = history_calendar(leagues, games)
    missing = expected.keys() - archive.keys() - history.keys()
    rows = calendar.explorer_rows(supplement, earlier_query(missing))
    require(len(rows) == len(missing) and {r['match_id'] for r in rows} == missing,
            'Incomplete or duplicate missing drafts')
    pool = {}
    for mid, g in expected.items():
        for source in (archive, history):
            if mid not in source:
                continue
            original = source[mid]
            m = {k: original[k] for k in ('matchId', 'seriesId', 'startedAtUs', 'completedAtUs', 'isPro')}
            m['leagueId'] = original.get('leagueId', g['league'])
            m['players'] = sorted([dict(slot=p['slot'], heroId=p['heroId']) for p in original['players']],
                                  key=lambda p: p['slot'])
            require(pool.setdefault(mid, m) == m, 'Different hero projections')
    for row in rows:
        mid = row['match_id']
        require(row['slots'] == SLOTS and (row['lobby_type'], row['game_mode']) == (1, 2)
                and row['tier'] == leagues[row['leagueid']]['tier'] and len(row['heroes']) == 10,
                'Invalid supplementary lobby or slots')
        pool[mid] = dict(matchId=mid, seriesId=row['series_id'], leagueId=row['leagueid'], isPro=True,
                         startedAtUs=str(row['start_time'] * 10**6),
                         completedAtUs=str((row['start_time'] + row['duration']) * 10**6),
                         players=[dict(slot=k, heroId=h) for k,h in zip(SLOTS, row['heroes'], strict=True)])
    for mid, g in expected.items():
        validate_game(mid, pool[mid], g)
    return pool


def bind_accounts(row, draft):
    mid, pairs = draft['matchId'], row['players']
    clocks.check_draft(draft, mid)
    require(row['id'] == mid and row['league'] == draft['leagueId'] and row['tier'] in ('professional', 'premium')
            and row['start_time'] * 10**6 == int(draft['startedAtUs'])
            and (row['start_time']+row['duration']) * 10**6 == int(draft['completedAtUs'])
            and sorted(slot for slot, _ in pairs) == SLOTS and len({a for _, a in pairs}) == 10
            and all(calendar.positive(a) and int(a) < 4294967295 for _, a in pairs),
            'Account receipt or slot mismatch')
    accounts = dict(pairs)
    return [dict(slot=p['slot'], heroId=p['heroId'], accountId=accounts[p['slot']])
            for p in sorted(draft['players'], key=lambda p: p['slot'])]


def bind_teams(rows, h2, teams):
    """Earlier encounters are identity anchors only. Team A follows the R2 numeric ID order."""
    anchors = {}
    for mid, row in rows.items():
        frozen = h2.get(mid)
        if not frozen or not frozen['pairedEligible'] or row['start_time']+row['duration'] >= CUTOFF:
            continue
        if {row['radiant'], row['dire']} != teams:
            continue
        side = frozen['teamASide']
        require(side in ('radiant', 'dire') and micros(frozen['startedAt']) == row['start_time'] * 10**6,
                'Invalid earlier encounter')
        for s, key in ((side, 'teamAId'), ('dire' if side == 'radiant' else 'radiant', 'teamBId')):
            value = frozen[key]
            require(calendar.positive(value) and anchors.setdefault(row[s], value) == value, 'Team binding conflict')
    require(anchors.keys() == teams and len(set(anchors.values())) == 2, 'Missing earlier team binding')
    return anchors

def reconstruct(provider, h2, archive, games):
    bracket = read_pinned(Path('.tools/h3-1win-20009') / win.BRACKET[0], win.BRACKET[1])
    membership = prior.source_membership(bracket, IDS, SID, check_score=True)
    info, = [s for s in bracket['series_infos'] if str(s['series_id']) == SID]
    require(str(bracket['info']['league_id']) == win.LEAGUE and info['start_time'] == CUTOFF
            and info['series_type'] == 3 and membership['status'] == 'complete_map_list'
            and membership['bestOf'] == 2 and membership['sourceMapIds'] == IDS
            and not set(IDS).intersection(h2), 'Different BO2 or already in R2')
    teams = {str(info['team_id_1']), str(info['team_id_2'])}
    receipt = read_pinned(provider / 'bo3-fresh-final/readback-s3-09-bo3-fresh-history-sources.json', prior.EXPLORER)
    rows = {}
    for page in receipt['explorer'].values():
        require(digest(page['body'].encode()) == page['sha256'] and micros(page['fetchedAt']) <= micros(SELECTED)
                and 'm.lobby_type=1' in page['query'] and 'm.radiant_win IS NOT NULL' in page['query'],
                'Invalid account archive')
        for r in json.loads(page['body'])['rows']:
            if {r['radiant'], r['dire']} == teams or r['id'] in IDS:
                require(r['id'] not in rows, 'Duplicate account row')
                rows[r['id']] = r
    anchors = bind_teams(rows, h2, teams)
    targets, lineup = [], None
    for mid in IDS:
        row, m, g = rows[mid], archive[mid], games[mid]
        validate_game(mid, m, g)
        require(g['series'] == SID and g['league'] == win.LEAGUE and g['seriesType'] == 3
                and (g['lobby'], g['mode']) == (1, 2) and {row['radiant'], row['dire']} == teams,
                'Wrong team or map')
        members = bind_accounts(row, m)
        current = {(row['radiant' if p['slot'] < 128 else 'dire'], p['accountId']) for p in members}
        require(lineup is None or lineup == current, 'Unexpected lineup change')
        lineup = current
        targets.append(dict(matchId=mid, seriesId=SID, startedAtUs=str(CUTOFF * 10**6),
                            receipt=fingerprint([row, m]), members=members,
                            teamASide=win.anchored_side(anchors, row['radiant'], row['dire'])))
    require(games[IDS[0]]['start'] == CUTOFF and games[IDS[0]]['end'] < games[IDS[1]]['start'],
            'Wrong first map cutoff or order')
    result = subprocess.run(['node', 'tools/research/recover-h3-1win-1126732-h2.mjs', str(provider.parent)],
                            input=canonical(dict(selectedAt=SELECTED, targets=targets)),
                            stdout=subprocess.PIPE, timeout=120, check=True)
    replay = json.loads(result.stdout)
    require(set(replay['rows']) == set(IDS), 'Partial H2 recovery')
    return replay


def peer(sha):
    return read_pinned(calendar.PEER / (sha + '.json'), sha)


def earlier_clocks(pool):
    report = read_pinned(EVIDENCE / 's3-04-h3-1win-clock-screen.json', clocks.REPORT_SHA)
    lookup = read_pinned(clocks.WORK / 'lookup-all.json', clocks.LOOKUP)
    publication, = [r for r in lookup['extra'] if r['sha256'] == prior.PC2]
    store = {}
    pc2 = peer(prior.PC2)
    require(pc2['format'] == publication['reportFormat'] and micros(publication['publishedAt']) <= micros(SELECTED),
            'Changed peer publication')
    for mid, row in pc2['h3']['candidateClocks'].items():
        if mid in pool:
            clocks.add_clock(store, pool, mid, row, 'pc2_1127050', publication['publishedAt'])
    for mid, row in report['processing'].items():
        if mid in pool:
            require(row['seriesId'] == pool[mid]['seriesId'], 'Clock from another series')
            clocks.add_clock(store, pool, mid, {**row, 'completedAtUs':int(row['completedAtUs'])}, row['source'], SELECTED)
    pilot = peer(PILOT)
    for mid, row in pilot['historicalProcessingClocks'].items():
        if mid in pool:
            clocks.add_clock(store, pool, mid, row, 'pc2_6877', SELECTED)
    return store


def pair_counts(history, targets):
    result = {}
    for mid, draft in targets.items():
        counts = [pair_coverage([m], draft) for m in history.values()]
        result[mid] = {side:sum(bool(c[side]) for c in counts) for side in clocks.SIDES}
    return result


def review_pairs(history, targets, times, known):
    hint = peer(HINT)
    # A deliberately wider planning window, never proof of a server build or deployment time.
    lower = micros(hint['extendedSearchFromUtc'])
    require(hint['workingBuild'] == '6882' and lower < micros(hint['archiveReferenceUtc']) < CUTOFF * 10**6,
            'Invalid search hint')
    recent = {k:m for k,m in history.items() if int(m['startedAtUs']) >= lower}
    screened = clocks.screen({**recent, **targets}, SID, IDS, times, {}, best_of=2, require_build=True)
    gap = screened['firstGap']
    require(gap and gap['mapId'] == IDS[0] and gap['kind'] == 'radiantAlly'
            and gap['status'] == 'processing_gap' and not gap['unverified'], 'Reassess the whole BO2')
    matches = {k for k,m in history.items() if pair_coverage([m], targets[IDS[0]])['radiantAlly']}
    require(matches.intersection(recent) == set(gap['late']), 'Incomplete clock evidence')
    older = sorted(matches - recent.keys())
    other = {r['matchId']: r['serverBuild'] for r in peer(PILOT)['headers'] if r['matchId'] in older}
    for mid in older:
        if mid in ESSENCE_HEADERS:
            other[mid] = ESSENCE_HEADERS[mid][0]
    return dict(lookbackHours=96, earlierMaps=len(history), leagues=Counter(m['leagueId'] for m in history.values()),
                matchingMapCounts=pair_counts(history, targets), targetBuildVerified=False,
                extendedSearchFromUtc=hint['extendedSearchFromUtc'], planningBuild=hint['workingBuild'],
                planningMaps=len(recent), planningMatches=pair_counts(recent, targets),
                mandatoryGap=gap, lateClocks={k:times[k] for k in gap['late']},
                absentFromExposure=[k for k in gap['late'] if not calendar.exposed(known, history[k]['seriesId'], [k])],
                earlierMatches=older, earlierKnownBuilds=other, fullWindowRuledOut=False)

def build(provider=Path('../dotaanalitic/.tools')):
    guard = read_pinned(WORK / 'guard.json', GUARD)
    previous = read_pinned(calendar.WORK / 'guard.json', calendar.GUARD_SHA)
    parent = read_pinned(EVIDENCE / 's3-04-h3-calendar-coverage.json', calendar.REPORT_SHA)
    calibration = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', win.REPORT_SHA)
    known = guard['inventory']
    require(known == previous['inventory'] and guard['revisions'] == previous['revisions']
            and micros(previous['observedAt']) <= micros(guard['observedAt']) <= micros(SELECTED)
            and calendar.exposed(known, SID, IDS) and parent['nextHistoryChecks'] == [SID]
            and parent['other1win'][SID]['missingFromH2'] == IDS
            and parent['verifiedCommon'] == calibration['verifiedCommon'], 'Unexpected scope or revision')
    sources = load_sources()
    win.check_protected_groups(provider, calibration, sources, {SID:IDS})
    page = read_pinned(calendar.WORK / 'calendar.json', calendar.PAGE_SHA)
    leagues, games = calendar.calendar(calendar.explorer_rows(page, calendar.query()))
    archive = prior.checked_page(prior.receipt('prior-96h.json'))
    earlier = read_pinned(WORK / 'earlier.json', EARLIER)
    require(micros(guard['observedAt']) <= micros(earlier['fetchedAt']) <= micros(SELECTED),
            'Supplement observation time mismatch')
    history = index(sources['history']['maps'])
    require(not set(IDS).intersection(history), 'Unexpected target in history')
    pool = history_pool(leagues, games, history, archive, earlier)
    targets = {mid:archive[mid] for mid in IDS}
    assessment = review_pairs(pool, targets, earlier_clocks(pool), known)
    h2 = reconstruct(provider, index(sources['h2']['rows']), archive, games)
    return dict(format='h3-1win-1126732-readiness-v1', scope='retrospective_development_reconstruction',
                seriesId=SID, mapIds=IDS, startedAtUs={k:str(games[k]['start'] * 10**6) for k in IDS},
                leagueId=win.LEAGUE, bestOf=2, cutoffAtUs=str(CUTOFF * 10**6), selectedAt=SELECTED,
                h2=h2, h2Basis='retrospective_actual_lineups', frozenH2Changed=False,
                history=assessment, extraDraftRows=len(pool.keys()-history.keys()-archive.keys()),
                extraDraftsFetchedAt=earlier['fetchedAt'], exposureObservedAt=guard['observedAt'],
                inputs=dict(calendar=calendar.REPORT_SHA, calendarPage=calendar.PAGE_SHA, bracket=win.BRACKET[1],
                            guard=GUARD, calibration=win.REPORT_SHA, accountArchive=prior.EXPLORER,
                            drafts=prior.FILES['prior-96h.json'], earlier=EARLIER, sourcePins=digest(PINS.read_bytes()),
                            clockScreen=clocks.REPORT_SHA, lookup=clocks.LOOKUP, peer=prior.PC2,
                            planningHint=HINT, pilot=PILOT,
                            replayBridge=digest(Path('tools/research/recover-h3-1win-1126732-h2.mjs')
                                                .read_text(encoding='utf-8').encode())),
                verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0, remainingMaps=parent['remainingMaps'],
                status='deferred_no_timely_radiant_pair_in_planning_window', independentEvaluation=False,
                liveIndependentClaimsVerified=False, targetOutcomesIncluded=False, scoringPerformed=False,
                trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(status=result['status'], sha256=REPORT_SHA)))
