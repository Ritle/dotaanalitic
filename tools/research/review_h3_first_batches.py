"""Offline replay of the two anchored batches in the H3 development request plan."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, audit_sources, digest, index, load_sources
from plan_h3_series_requests import LATEST, LOCATORS, observations_through_dreamleague
from review_h3_dreamleague_two_series import changed_coverage, record_evidence
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_late_pilot_builds import captured_header, read_pinned, require

PLAN = ('docs/evidence/s3-04-h3-series-request-plan.json', '1846f50c5eda91d7454ae02a79ea52666f5dbf707fc0e9d614ab97148d165078')
RECEIPTS = ('.tools/h3-first-batches-receipts.json', '1732e804a011077e218cbd18d5a8122186ac06546d9b8ddfbc90d210d049042b')
VALVE = ('.tools/h2-membership-valve-20261123/sources.json', 'b1a0c71d7034e435827358dc77d9a538d81458d39f80b96a336f71dbed270b06')
# STRATZ version IDs from the archived Birmingham and late-pilot clock checks.
VERSIONS = {'19422': {'6725': 183, '6726': 184}, '20279': {'6934': 190}}
REPORT = Path('docs/evidence/s3-04-h3-first-batches.json')


def source_membership(archive, targets, series_id, *, check_score=False):
    def nodes(groups):
        for group in groups:
            yield from group['nodes']
            yield from nodes(group['node_groups'])

    local = set(targets)
    matches = [n for n in nodes(archive['node_groups'])
               if any(str(m['match_id']) in local for m in n['matches'])]
    if len(matches) != 1:
        return dict(status='ambiguous_or_missing_bracket_node')
    node = matches[0]
    native_id = str(node['series_id'])
    infos = [s for s in archive['series_infos'] if str(s['series_id']) == native_id]
    ids = [str(m['match_id']) for m in node['matches']]
    best_of = {1:1, 2:3, 3:5, 4:2}.get(node['node_type'])
    if len(infos) != 1 or native_id != series_id or len(set(ids)) != len(ids):
        return dict(status='ambiguous_or_conflicting_series_info')
    info = infos[0]
    if (sorted(ids) != sorted(map(str, info['match_ids'])) or
            best_of != {0:1, 1:3, 2:5, 3:2}.get(info['series_type']) or
            {node['team_id_1'], node['team_id_2']} != {info['team_id_1'], info['team_id_2']}):
        return dict(status='bracket_and_series_info_disagree')
    missing, extra = set(ids) - local, local - set(ids)
    if missing or extra:
        status = 'different_map_list'
    elif not (node['has_started'] is True and node['is_completed'] is True):
        status = 'node_not_completed'
    elif not best_of or not best_of//2 + 1 <= len(ids) <= best_of:
        status = 'map_count_outside_format'
    elif check_score and not terminal_score(node, best_of, len(ids)):
        status = 'source_score_inconsistent'
    else:
        status = 'complete_map_list'
    return dict(status=status, valveSeriesId=native_id, nodeId=node['node_id'], bestOf=best_of,
                sourceMapIds=ids, missingFromLocal=sorted(missing), extraLocal=sorted(extra))


def terminal_score(node, best_of, map_count):
    teams = [node['team_id_1'], node['team_id_2']]
    scores = [node.get('team_1_wins'), node.get('team_2_wins')]
    if (any(type(t) is not int or t <= 0 for t in teams) or teams[0] == teams[1]
            or any(type(n) is not int or n < 0 for n in scores) or sum(scores) != map_count):
        return False
    wins = [m.get('winning_team_id') for m in node['matches']]
    return (scores == [wins.count(t) for t in teams]
            and (map_count == 2 if best_of == 2 else max(scores) == best_of//2 + 1 and min(scores) < max(scores)))


def audit_rows(sources, builds, clocks, *, verified_client_profiles=None):
    audit = audit_sources(sources, builds, clocks, verified_client_profiles=verified_client_profiles)
    return audit, {r['id']: r for r in audit['maps']}


def run():
    queue, receipts, latest, locators, valve_index = [read_pinned(*p) for p in (PLAN, RECEIPTS, LATEST, LOCATORS, VALVE)]
    sources = load_sources()
    require(digest(PINS.read_bytes()) == queue['sourcePinsSha256'] == latest['sourcePinsSha256'], 'Source set changed')
    builds, clocks = observations_through_dreamleague(sources, latest)
    report, _, _ = review_batches(queue, receipts, sources, builds, clocks, locators, valve_index,
                                  queue['baselineCoverage'], dict([PLAN, RECEIPTS, LATEST, LOCATORS, VALVE]),
                                  report_format='h3-first-series-batches-v1', check_score=False)
    return report


def needed_clocks(batch, rows, builds):
    build = batch['buildHypothesis']
    if build is None:
        return set()
    needed = set()
    for group in batch['batch']:
        for mid, history in group['historyToVerify'].items():
            donors = [history] if isinstance(history, str) else history
            if not rows[mid]['complete'] and builds.get(mid) == build and all(builds.get(d) == build for d in donors):
                needed.update(donors)
    require(needed <= set(batch['clockIds']), 'Unplanned provider request')
    return needed


def review_batches(queue, receipts, sources, builds, clocks, locators, valve_index, baseline, inputs,
                   *, report_format, check_score, versions=VERSIONS, verified_client_profiles=None,
                   include_build_discovery=False):
    maps = index(sources['history']['maps'])
    before, before_rows = audit_rows(sources, builds, clocks, verified_client_profiles=verified_client_profiles)
    require({w:s['complete'] for w,s in before['windows'].items()} == baseline, 'Baseline differs')
    batches = [(event, b) for event in queue['events'] if event['providerLeagueId'] in versions
               for b in event['batches'] if b['buildHypothesis'] is not None or include_build_discovery]
    header_ids = {mid for _, b in batches for mid in b['headerIds']}
    require({k for k in receipts if k.isdecimal()} == header_ids, 'Replay requests differ from plan')
    headers = {}
    for mid in sorted(header_ids):
        receipt = receipts[mid]
        require(locators[mid]['sourceSha256'] == maps[mid]['receiptSha256'] and receipt['url'] == locators[mid]['url'],
                'Replay differs from registered locator')
        header = captured_header(mid, maps[mid], receipt)
        headers[mid] = header
        if header['serverBuild'] is not None:
            record_evidence(builds, mid, header['serverBuild'])

    _, after_headers = audit_rows(sources, builds, clocks, verified_client_profiles=verified_client_profiles)
    verified_clocks = {}
    for event, batch in batches:
        league = event['providerLeagueId']
        for mid in sorted(needed_clocks(batch, after_headers, builds)):
            version = versions[league].get(builds[mid])
            require(version is not None, 'Missing STRATZ version for the observed replay build')
            clock = clock_row(maps[mid], receipts['stratz-'+mid], True, league=int(league), version=version)
            verified_clocks[mid] = clock
            record_evidence(clocks, mid, {field:clock[field] for field in ('parsedDateTime', 'statsDateTime')})
    require(set(receipts) == header_ids | {'stratz-'+i for i in verified_clocks}, 'Unexpected receipt')

    current, after = audit_rows(sources, builds, clocks, verified_client_profiles=verified_client_profiles)
    gained = changed_coverage(before_rows, after)
    groups = []
    for event, batch in batches:
        league = event['providerLeagueId']
        source, = [v for v in valve_index if v['key'] == league]
        archive = read_pinned(source['file'], source['sha256'])
        require(source['status'] == 200 and str(archive['info']['league_id']) == league, 'Wrong Valve league')
        inputs[source['file']] = source['sha256']
        for g in batch['batch']:
            key = g['series']
            provider, sid = json.loads(key)
            members = {m['matchId'] for m in sources['meta'] if m['seriesProvider'] == provider and m['sourceSeriesId'] == sid}
            require(members == set(g['targets']), 'Frozen series membership differs')
            drafts = []
            for mid in g['targets']:
                row = after[mid]
                require(row['window'] == event['window'] and row['series'] == key, 'Target identity changed')
                t = maps[mid]
                donor = g['historyToVerify'].get(mid)
                context = coverage([maps[i] for i in row['timely']], t)
                draft = dict(matchId=mid, cutoffAtUs=t['startedAtUs'], build=row['build'],
                             clientDelta=row['client'], context=context)
                if isinstance(donor, list):
                    draft.update(plannedHistoryIds=donor, plannedHistoryProcessedBeforeStartByMap={
                        d: processed_before(clocks[d], int(t['startedAtUs'])) if d in clocks else None for d in donor})
                else:
                    draft.update(plannedHistoryId=donor,
                                 plannedHistoryProcessedBeforeStart=processed_before(clocks[donor], int(t['startedAtUs']))
                                 if donor in clocks else None)
                draft.update(coveredAfterHeaders=after_headers[mid]['complete'], complete=row['complete'])
                drafts.append(draft)
            groups.append(dict(seriesKey=key, window=event['window'], leagueId=league, drafts=drafts,
                               frozenSeriesCovered=all(d['complete'] for d in drafts),
                               valveMembership=source_membership(archive, members, sid, check_score=check_score)))
    targets = {d['matchId'] for g in groups for d in g['drafts']}
    report = dict(format=report_format, scope='exposed_development_only', inputs=inputs,
                sourcePinsSha256=queue['sourcePinsSha256'], headers=headers, historicalClocks=verified_clocks,
                targetSeries=groups, newlyCoveredMaps=gained, additionalMapsOutsideBatch=sorted(set(gained)-targets),
                wholeByFrozenMembership=sum(g['frozenSeriesCovered'] for g in groups),
                coveredWithCompleteValveList=sum(g['frozenSeriesCovered'] and g['valveMembership']['status']=='complete_map_list'
                                                 for g in groups),
                windows={w:dict(before=baseline[w], after=s['complete']) for w,s in current['windows'].items()},
                partialSeries=current['partiallyCoveredSeries'], strictEligibleMaps=current['strictEligibleMaps'],
                scored=False, trainingPerformed=False, deployable=False)
    return report, before_rows, after


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    args = parser.parse_args()
    result = run()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, allow_nan=False)+'\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published batch report differs')
    print(json.dumps(result['windows']))
