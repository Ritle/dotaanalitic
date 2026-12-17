"""Reconcile the H3 summer calendar without requesting results or changing eligibility."""
import argparse
from collections import Counter
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, digest, index, load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_calibration import memberships, protected_splits
from review_h3_ewc_clock_screen import ASSIGNED, exposed
from review_h3_late_pilot_builds import read_pinned
from review_h3_ti_clock_screen import PEER
from review_h3_ti_cross_6902_6903 import explorer_rows
from review_h3_tier1_calibration import BRACKET, BRACKETS, CACHE, LIMIT, MANIFEST, START, REPORT_SHA as INVENTORY
import review_h3_joint_calendar as joint

WORK = Path('.tools/h3-calendar-coverage')
GUARD_SHA = 'eb5f1607530b26202fecddc1a500b5d5e3572ea693244094f07b2931167f5a28'
PAGE_SHA = 'a6b45396fa3d3eb113ce3d7f478f8e7ca2b579687bdad9f1b1a3c6fd12e7681a'
REPORT_SHA = '39ddbf905c296dc96707f14e51c1cbd3cd8f43b5f6e2950b16acb1f06bec0c21'
PC2_GROUP = '583cbc9dfe32247b9e39d29142819d6bf315494b8367a536fd190ba783de0454'
PC2_PLAYOFF = '8f54801aa36ac2546d08e0f887755f771bf0d400e6137ba081033068ae78105d'
SUMMER = 'h3-pc2-calibration-source-inventory-r1.json'
ESSENCE = '20009'
# Edition-level correspondence only. No PandaScore stage is assigned to an individual series.
EDITIONS = {'19785': '10728', '19719': '10828', ESSENCE: '10832'}


def query():
    return f"""SELECT m.leagueid::text,l.name AS league_name,l.tier,count(*)::int AS maps,
json_agg(json_build_array(m.match_id::text,m.series_id::text,m.start_time,m.duration,m.series_type,m.lobby_type,m.game_mode)
ORDER BY m.start_time,m.match_id) AS games,
(sum(count(*)) over())::int AS total_maps,(count(*) over())::int AS total
FROM matches m LEFT JOIN leagues l ON l.leagueid=m.leagueid
WHERE m.leagueid>0 AND m.start_time>={START} AND m.start_time<{LIMIT}
GROUP BY m.leagueid,l.name,l.tier
ORDER BY m.leagueid LIMIT 501"""


def positive(value):
    return isinstance(value, str) and re.fullmatch('[1-9][0-9]*', value) is not None


def calendar(rows):
    """Preserve every league even when it is unranked, excluded or missing a name."""
    by_league, games, owners = {}, {}, {}
    for row in rows:
        league = row['leagueid']
        require(positive(league) and league not in by_league and row['maps'] == len(row['games']) > 0,
                'Invalid or duplicate league')
        by_league[league] = row
        for mid, sid, start, duration, kind, lobby, mode in row['games']:
            require(positive(mid) and mid not in games and type(start) is int and START <= start < LIMIT
                    and type(duration) is int and duration > 0, 'Invalid calendar map or time')
            if sid in (None, '0'):
                sid = None
            else:
                require(positive(sid) and owners.setdefault(sid, league) == league, 'Series crosses leagues')
            games[mid] = dict(league=league, series=sid, start=start, end=start + duration,
                              seriesType=kind, lobby=lobby, mode=mode)
    require(games and all(r['total_maps'] == len(games) for r in rows), 'Incomplete calendar')
    return by_league, games


def catalogue(annual, tier, summer):
    require(annual['format'] == 'pandascore-annual-team-link-audit-v1' and annual['year'] == 2026
            and annual['source'] == 'https://api.pandascore.co/dota2/tournaments', 'Unexpected annual source')
    stages, seen = {}, set()
    for item in annual['stages']:
        start, end = micros(item['beginAt']), micros(item['endAt'])
        require(start < end and item['id'] not in seen, 'Invalid stage')
        seen.add(item['id'])
        if end <= START * 10**6 or start >= LIMIT * 10**6:
            continue
        stages.setdefault(item['editionId'], []).append({k: item[k] for k in (
            'id', 'league', 'edition', 'name', 'beginAt', 'endAt', 'tier')})
    # The reference calendar records inclusive date ranges, unlike the map-start audit.
    entries = [r for r in tier['rows'] if r['start'] < '2026-09-01' and r['end'] >= '2026-07-01']
    require(len(entries) == len(EDITIONS) and {r['openDotaLeagueId'] for r in entries} == EDITIONS.keys()
            and entries == summer['archivedTier1CalendarMatches'], 'Review changed Tier 1 scope')
    require(set(EDITIONS.values()) <= stages.keys(), 'Missing edition in PandaScore')
    return stages, entries


def node_index(groups):
    """Match only by series and ordered IDs. Team names and nearby dates never fill gaps."""
    result = {}

    def walk(group):
        for node in group['nodes']:
            if not node['matches']:
                continue
            key = str(node['series_id'])
            ids = [str(x['match_id']) for x in node['matches']]
            require(positive(key) and key not in result and len(set(ids)) == len(ids),
                    'Duplicate or unbound bracket node')
            require(node['has_started'] is True and node['is_completed'] is True, 'Incomplete bracket node')
            result[key] = dict(group=str(group['node_group_id']), name=group['name'] or None,
                               maps=ids, seriesType={1: 0, 2: 1, 3: 2, 4: 3}.get(node['node_type']))
        for child in group['node_groups']:
            walk(child)

    for group in groups:
        walk(group)
    return result


def compare_series(sid, ids, games, league, start, kind, node):
    require(positive(sid) and ids and len(ids) == len(set(ids)) and all(positive(k) for k in ids)
            and START <= start < LIMIT, 'Invalid Valve list')
    require(not node or (node['maps'] == ids and node['seriesType'] == kind), 'Different node order or format')
    absent, unknown = [], []
    for mid in ids:
        if mid not in games:
            absent.append(mid)
            continue
        g = games[mid]
        require(g['league'] == league and (mid != ids[0] or start == g['start']), 'Different league or opener')
        if g['series'] is None:
            unknown.append(mid)
        else:
            require((g['series'], g['seriesType']) == (sid, kind), 'Different series or format')
    return dict(mapIds=ids, nativeType=kind, absentFromOpenDota=absent, missingOpenDotaSeries=unknown,
                nodeGroupId=node['group'] if node else None, nodeName=node['name'] if node else None)


def brackets(provider, inventory, games):
    result, seen, by_map = {}, set(), {}
    for league in EDITIONS:
        path, sha = ((Path('.tools/h3-1win-20009') / BRACKET[0], BRACKET[1]) if league == ESSENCE
                     else (provider / BRACKETS[league][0], BRACKETS[league][1]))
        data = read_pinned(path, sha)
        require(str(data['info']['league_id']) == league and inventory['inputs']['brackets'][league] == sha,
                'Different Valve snapshot')
        nodes = node_index(data['node_groups'])
        rows = {}
        for record in data['series_infos']:
            sid = str(record['series_id'])
            ids = list(map(str, record['match_ids']))
            frozen = inventory['inventory'].get(sid)
            require(sid not in seen and frozen and (frozen['league'], frozen['maps']) == (league, ids)
                    and by_map.keys().isdisjoint(ids), 'New, duplicate or changed Valve series')
            seen.add(sid)
            by_map.update(dict.fromkeys(ids, sid))
            rows[sid] = compare_series(sid, ids, games, league, record['start_time'], record['series_type'],
                                       nodes.get(sid))
        require(nodes.keys() <= rows.keys(), 'Unlisted series in bracket nodes')
        result[league] = rows
    require(seen == inventory['inventory'].keys(), 'Missing Valve series')
    require(all(g['series'] not in seen or by_map.get(mid) == g['series'] for mid, g in games.items()),
            'Additional game of a reviewed series')
    return result, by_map


def secondary_index(editions, games):
    """Spectral dates in the PC2 report describe finishes. They cannot establish map start times."""
    result, unique = {}, set()
    for league, item in editions.items():
        overlap, disagreements = [], {}
        count = 0
        for group in item['observedGroups']:
            for mid in group['mapIds']:
                require(positive(mid) and mid not in unique, 'Duplicate secondary map')
                unique.add(mid)
                count += 1
                if mid not in games:
                    continue
                require(games[mid]['league'] == league, 'Secondary league conflict')
                overlap.append(mid)
                if games[mid]['series'] != group['seriesId']:
                    disagreements[mid] = dict(secondary=group['seriesId'], openDota=games[mid]['series'])
        require(count == item['secondaryWindowMaps'], 'Incomplete secondary groups')
        result[league] = dict(name=item['name'], listed=count, shared=len(overlap),
                              onlySecondary=count - len(overlap), seriesDifferences=disagreements)
    return result


def reviewed_essence(rows):
    group = read_pinned(PEER / (PC2_GROUP + '.json'), PC2_GROUP)
    playoff = read_pinned(PEER / (PC2_PLAYOFF + '.json'), PC2_PLAYOFF)
    reviewed = {}
    for packet, kind, key in ((group['results'], 'group', 'targetIds'), (playoff['playoffSeries'], 'playoff', 'mapIds')):
        for item in packet:
            sid = item['seriesId']
            require(sid in rows and item[key] == rows[sid]['mapIds']
                    and reviewed.setdefault(sid, kind) == kind, 'Different 1win report membership')
    require(Counter(reviewed.values()) == {'group': 7, 'playoff': 10}, 'Changed 1win targets')
    return reviewed


def review_reserve(row, sid, games, known, splits, h2):
    ids = row['mapIds']
    if not exposed(known, sid, ids):
        return dict(status='outside_exposure')
    if sid == ASSIGNED or memberships(splits, sid, ids):
        return dict(status='protected')
    if row['nativeType'] != 3 or len(ids) != 2 or row['absentFromOpenDota'] or row['missingOpenDotaSeries']:
        return dict(status='incomplete_identity')
    first, last = (games[k] for k in ids)
    require(all(g['league'] == ESSENCE and g['series'] == sid and g['seriesType'] == 3
                for g in (first, last)), 'Unbound BO2')
    if not (first['end'] < last['start'] and last['end'] < LIMIT
            and all((g['lobby'], g['mode']) == (1, 2) for g in (first, last))):
        return dict(status='timing_or_mode_gap')
    paired = []
    reasons = {}
    for mid in ids:
        if mid in h2:
            entry = h2[mid]
            require(json.loads(entry['seriesKey']) == ['opendota', sid]
                    and entry['nominalWindow'] == 'calibration', 'H2 identity or partition conflict')
            if entry['pairedEligible']:
                paired.append(mid)
            else:
                reasons[mid] = entry['reasons']
    return dict(status='check_history' if row['nodeGroupId'] else 'missing_node', mapIds=ids,
                missingFromH2=[mid for mid in ids if mid not in h2], eligibleH2=paired, h2Reasons=reasons,
                firstMapAt=first['start'], nodeGroupId=row['nodeGroupId'])


def edition_summary(rows, league, games, by_map, known):
    present = {mid for mid, g in games.items() if g['league'] == league}
    absent = [mid for r in rows.values() for mid in r['absentFromOpenDota']]
    return dict(series=len(rows), maps=sum(len(r['mapIds']) for r in rows.values()),
                sharedMaps=len(present & by_map.keys()), additionalOpenDotaIds=sorted(present - by_map.keys()),
                absentOpenDotaIds=sorted(absent), absentButRegistered=sorted(set(absent) & set(known['mapIds'])),
                missingOpenDotaSeries=sorted(mid for r in rows.values() for mid in r['missingOpenDotaSeries']),
                noBracketNode=sorted(s for s, r in rows.items() if r['nodeGroupId'] is None),
                nodeSeriesCounts=Counter(r['nodeGroupId'] for r in rows.values() if r['nodeGroupId'] is not None))


def league_summary(row, games, known):
    group = [games[mid] for mid, *_ in row['games']]
    dated = [g['start'] for g in group]
    return dict(name=row['league_name'], providerTier=row['tier'], inReference=row['leagueid'] in EDITIONS,
                maps=len(group), identifiedSeries=len({g['series'] for g in group if g['series']}),
                missingSeries=sum(not g['series'] for g in group), firstStart=min(dated), lastStart=max(dated),
                registeredMaps=sum(mid in known['mapIds'] for mid, *_ in row['games']),
                finishedProLobbyCMWithSeries=sum(g['series'] is not None and g['lobby'] == 1 and g['mode'] == 2
                                                and g['end'] < LIMIT and row['tier'] in ('professional', 'premium')
                                                for g in group))


def build(provider=Path('../dotaanalitic/.tools')):
    guard = read_pinned(WORK / 'guard.json', GUARD_SHA)
    prior = read_pinned(joint.WORK / 'guard.json', joint.GUARD_SHA)
    parent = read_pinned(EVIDENCE / 's3-04-h3-joint-calendar.json', joint.REPORT_SHA)
    require(guard['inventory'] == prior['inventory'] and guard['revisions'] == prior['revisions']
            and micros(guard['observedAt']) >= micros(prior['observedAt']), 'Changed exposure')
    known = guard['inventory']
    manifest = read_pinned(*MANIFEST)
    inventory = read_pinned(EVIDENCE / 's3-04-h3-tier1-calibration-extension.json', INVENTORY)
    summer = read_pinned(CACHE / SUMMER, manifest['receipts'][SUMMER])

    def archived(name):
        sha, = [v for k, v in summer['inputs'].items() if Path(k).name == name]
        return read_pinned(EVIDENCE / name, sha), sha

    tier, tier_sha = archived('s3-09-pc2-tier-calendar-index-20261207.json')
    audit, audit_sha = archived('2026-tournament-history-coverage-audit.json')
    annual_sha = audit['sources']['calendar']['sha256']
    annual = read_pinned(provider / 'team-links-2026-r2.json', annual_sha)
    stages, entries = catalogue(annual, tier, summer)
    require(len(annual['stages']) == audit['calendarStages'] and micros(annual['snapshotAt']) < micros(guard['observedAt']),
            'Different PandaScore snapshot')
    page = read_pinned(WORK / 'calendar.json', PAGE_SHA)
    require(micros(page['fetchedAt']) >= micros(guard['observedAt']), 'Stale calendar')
    leagues, games = calendar(explorer_rows(page, query()))
    require(EDITIONS.keys() <= leagues.keys(), 'Missing calendar control league')
    for item in entries:
        league = leagues[item['openDotaLeagueId']]
        require(league['league_name'] == item['name'] and league['tier'] in ('professional', 'premium'),
                'Changed control league metadata')
    native, by_map = brackets(provider, inventory, games)
    evidence = {k: edition_summary(v, k, games, by_map, known) for k, v in native.items()}
    secondary = secondary_index(summer['editions'], games)
    src = load_sources()
    pinned, = [v for k, v in summer['inputs'].items() if Path(k).name == PINS.name]
    require(digest(PINS.read_bytes()) == pinned
            and not src['h2']['independentTest'] and not src['h2']['syntheticOnly'], 'Wrong H2 partition')
    splits = protected_splits(provider, src, {ESSENCE})
    h2 = index(src['h2']['rows'])
    reviewed = reviewed_essence(native[ESSENCE])
    remaining = {s: review_reserve(r, s, games, known, splits, h2)
                 for s, r in native[ESSENCE].items() if s not in reviewed}
    return dict(format='h3-calendar-coverage-v1', scope='retrospective_calendar_metadata_only',
                inputs=dict(inventory=INVENTORY, manifest=MANIFEST[1], summer=manifest['receipts'][SUMMER],
                            tierIndex=tier_sha, annualAudit=audit_sha, pandaScore=annual_sha, pandaAt=annual['snapshotAt'],
                            parent=joint.REPORT_SHA, pc2Group=PC2_GROUP, pc2Playoff=PC2_PLAYOFF,
                            calendar=PAGE_SHA, fetchedAt=page['fetchedAt'], exposure=GUARD_SHA,
                            observedAt=guard['observedAt'], revisions=len(guard['revisions'])),
                fromInclusive=START, untilExclusive=LIMIT, mapCount=len(games),
                leagues={k: league_summary(v, games, known) for k, v in leagues.items()},
                referenceTier1=entries, referenceComplete=tier['complete'], editionLinks=EDITIONS,
                pandaStages=stages, secondaryByFinish=secondary, valve=evidence,
                previouslyReviewed1win=reviewed, other1win=remaining,
                nextHistoryChecks=sorted(s for s, r in remaining.items() if r['status'] == 'check_history'),
                calibrationMapsAdded=0, verifiedCommon=parent['verifiedCommon'], remainingMaps=parent['remainingMaps'],
                completeProviderCoverageEstablished=False, targetOutcomesIncluded=False, scoringPerformed=False,
                independentEvaluation=False, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected calendar coverage revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(maps=result['mapCount'], nextHistoryChecks=result['nextHistoryChecks'], sha256=REPORT_SHA)))
