"""Verify external professional history for the final three H3 training series."""
import argparse
from collections import Counter
from datetime import datetime
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_after_1072296 import wallachia_cct_context
from plan_h3_after_1088795 import verify_boundaries
from plan_h3_after_birmingham_6725 import REVISION
from review_h3_birmingham_build import pair_coverage
from review_h3_birmingham_6725_cross_event import explorer_rows, SLOTS
from review_h3_blast6_6694 import verify_locator
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from review_h3_wallachia7_8719282248 import ROOT, utc


QUEUE = (
    ROOT / 'docs/evidence/s3-04-h3-training-follow-up-after-birmingham-6725.json',
    'fea823fa4344fef9b1c752e4fc27b465dcf4fa978eea09353b7fe1a22cc14857',
)
EVENTS = {'1066267': (19269, 183), '1067332': (19269, 183), '1088332': (19543, 186), '1068145': (19269, 183)}
CLOCK_FILES = {
    '1066267': ('6711', '6711-verified-events', '6711-other'),
    '1067332': ('6714',),
    '1088332': ('6772',),
    '1068145': ('6715', '6715-other-dire'),
}
# Published final scores are ordered by the explicit provider team IDs.
SOURCES = {
    '1066267': dict(matchId='8696922169', teamIds=[9768002, 9425656], score=[2, 0],
                    links=['https://destiny-league.com/match/108/',
                           'https://hawk.live/dota-2/matches/destiny-league-2026-season-36/lsg-vs-lunar-vibes']),
    '1067332': dict(matchId='8699805664', teamIds=[9928636, 10028056], score=[2, 0],
                    links=['https://liquipedia.net/dota2/EPL/Championship/2',
                           'https://www.sofascore.com/esports/match/alohasquad-team-lynx/vkFisDUpj']),
    '1088332': dict(matchId='8777437242', teamIds=[5017210, 10108166], score=[2, 1],
                    links=['https://liquipedia.net/dota2/Team_Resilience/Played_Matches',
                           'https://zum.gg/en/dota2/matches/esl-challenger-china-powered-by-acl/mideng-dreamer-vs-team-resilience']),
}
RESERVE_CONFLICTS = {
    '8704114762': ('https://axioma.gg/en/event/9158/matches', [1, 2]),
    '8704381351': ('https://hawk.live/dota-2/matches/ultras-dota-pro-league-2025-2026-season-51/la-passion-vs-eye-gaming-3', [1, 2]),
}


def valid_id(value):
    return isinstance(value, str) and re.fullmatch(r'[1-9][0-9]{0,18}', value) is not None


def window_archive(read, *, build, start, end, league, frozen_controls):
    indexed = explorer_rows(read(f'explorer-{build}-index.json'))
    entries = {row['match_id']: row for row in indexed}
    require(len(entries) == len(indexed) and all(
        valid_id(mid) and type(row['leagueid']) is int and row['leagueid'] > 0
        and row['lobby_type'] == 1 and type(row['start_time']) is int and type(row['duration']) is int
        and start <= row['start_time'] < row['start_time'] + row['duration'] < end
        for mid, row in entries.items()), 'Invalid or duplicate Explorer map index')
    controls = {mid for mid, row in entries.items() if row['leagueid'] == league}
    require(frozen_controls and controls == frozen_controls, 'Explorer target-league positive control differs')
    external = entries.keys() - controls
    drafts = explorer_rows(read(f'explorer-{build}-drafts.json'))
    require(len({row['match_id'] for row in drafts}) == len(drafts)
            and {row['match_id'] for row in drafts} == external, 'Missing or duplicate external drafts')
    observations = {}
    for row in drafts:
        require(len(row['slots']) == 10 and set(row['slots']) == SLOTS
                and len(set(row['heroes'])) == 10
                and all(type(h) is int and h > 0 for h in row['heroes'])
                and all(type(k) is int and k >= 0 for k in row['kills']), 'Invalid external draft')
        observations[row['match_id']] = [dict(slot=s, heroId=h, kills=k)
                                         for s, h, k in zip(row['slots'], row['heroes'], row['kills'], strict=True)]
    return entries, observations


def screen(read, queue, sources):
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    exact = {row['seriesId']: row for row in queue['exact']['partlyCovered']}
    targets = [*queue['recoveryPriority']['primary'], *queue['recoveryPriority']['reserve']]
    require({row['seriesId'] for row in targets} == EVENTS.keys(), 'Search series scope differs')
    result, observations = {}, {}
    for row in targets:
        sid, build = row['seriesId'], row['serverBuild']
        league, _ = EVENTS[sid]
        start, end = [int(datetime.fromisoformat(row[key]).timestamp()) for key in ('searchFrom', 'cutoffAt')]
        part = exact[sid]
        require(end * 10**6 == int(part['cutoffAtUs']) == min(int(maps[mid]['startedAtUs']) for mid in part['targetIds'])
                and part['build'] == build, 'Archive window differs from the series cutoff')
        (target, signals), = row['missingSignals'].items()
        controls = {mid for mid, match in maps.items() if meta[mid]['leagueId'] == row['leagueId']
                    and start * 10**6 <= int(match['startedAtUs']) < int(match['completedAtUs']) < end * 10**6}
        entries, drafts = window_archive(read, build=build, start=start, end=end, league=league, frozen_controls=controls)
        candidates = []
        for mid, players in drafts.items():
            entry = entries[mid]
            if (not valid_id(entry['series_id']) or entry['series_id'] == sid
                    or mid in maps or mid in queue['excludedFromSharedHistory']):
                continue
            start_us = entry['start_time'] * 10**6
            complete_us = start_us + entry['duration'] * 10**6
            match = dict(matchId=mid, seriesId=entry['series_id'], isPro=entry['tier'] == 'professional',
                         startedAtUs=str(start_us), completedAtUs=str(complete_us), players=players)
            pairs = pair_coverage([match], maps[target])
            matching = {signal: pairs[signal] for signal in signals if pairs[signal]}
            if matching:
                observations[mid] = match
                candidates.append(dict(matchId=mid, sourceSeriesId=entry['series_id'], leagueId=entry['leagueid'],
                                       leagueName=entry['league_name'], tier=entry['tier'], matchingPairs=matching,
                                       completedAtUs=str(complete_us)))
        candidates.sort(key=lambda hit: (int(hit['completedAtUs']), hit['matchId']))
        result[sid] = dict(serverBuild=build, window=[row['searchFrom'], row['cutoffAt']], missingMap=target,
                           missingSignals=signals, indexedMaps=len(entries), targetLeagueControls=len(controls),
                           externalDrafts=len(drafts), matchesByTier=dict(Counter(hit['tier'] for hit in candidates)),
                           candidates=candidates)
    return result, observations


def provider_body(receipt, endpoint):
    require(receipt['endpoint'] == endpoint and receipt['status'] == 200
            and digest(receipt['body'].encode()) == receipt['sha256'], 'Provider receipt differs')
    return json.loads(receipt['body'])


def screen_clocks(read, result, observations):
    endpoint = 'https://api.stratz.com/graphql'
    verified = {}
    for sid, report in result.items():
        _, version = EVENTS[sid]
        cutoff = int(datetime.fromisoformat(report['window'][1]).timestamp()) * 10**6
        candidates = {row['matchId']: row for row in report['candidates']}
        seen = {}
        for batch in CLOCK_FILES[sid]:
            receipt = read(f'stratz-{batch}.json')
            value = provider_body(receipt, endpoint)
            require(not value.get('errors') and isinstance(value['data'], dict), 'Invalid STRATZ batch')
            for alias, raw in value['data'].items():
                mid = alias[1:]
                require(alias.startswith('m') and mid in candidates and mid not in seen, 'Unplanned clock response')
                if raw is None:
                    seen[mid] = {'status': 'unavailable'}
                    continue
                match = {**observations[mid], 'isPro': True}
                body = json.dumps({'data': {'match': raw}})
                row = clock_row(match, {**receipt, 'url': endpoint, 'body': body, 'sha256': digest(body.encode())},
                                True, league=candidates[mid]['leagueId'], version=version)
                timestamps = row['parsedDateTime'], row['statsDateTime']
                timely = processed_before(row, cutoff)
                seen[mid] = dict(status='timely' if timely else ('missing' if None in timestamps else 'late'),
                                 readyAt=utc(max(timestamps)) if None not in timestamps else None, **row)
        require({mid for mid, hit in candidates.items() if hit['tier'] == 'professional'} <= seen.keys(),
                'A professional candidate was not checked')
        report['clockScreen'] = seen
        report['clockCounts'] = dict(Counter(row['status'] for row in seen.values()))
        verified[sid] = {mid: row for mid, row in seen.items() if row['status'] == 'timely'}
    return verified


def native_series(read, match, league):
    receipt = read(f'valve-{league}.json')
    archive = provider_body(receipt, 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001')
    require(receipt['league'] == str(league) and archive['info']['league_id'] == league, 'Wrong Valve league')
    native, = [row for row in archive['series_infos'] if str(row['series_id']) == match['seriesId']]
    members = native['match_ids']
    require(native['series_type'] == 1 and len(members) == len(set(members))
            and all(valid_id(mid) for mid in members) and match['matchId'] in members, 'Invalid Valve BO3 map list')
    return native


def replay_source(read, hashes, match, league, build):
    mid = match['matchId']
    filename = f'od-{mid}.json'
    raw = read(filename)
    projection = {**match, 'isPro': True, 'receiptSha256': hashes[filename]}
    url = verify_locator(projection, raw, league=str(league))
    replay = captured_header(mid, projection, read(f'replay-{mid}.json'))
    require(replay['url'] == url and replay['serverBuild'] == build, 'Different donor replay build or locator')
    return projection, raw, replay


def confirmed_series(read, native, league, published, cutoff):
    members = native['match_ids']
    teams, score = published['teamIds'], published['score']
    require({native['team_id_1'], native['team_id_2']} == set(teams) and len(teams) == 2
            and len(members) == sum(score) and max(score) == 2 and min(score) in (0, 1),
            'Valve map list differs from the published final score')
    wins = Counter()
    previous_end = None
    for mid in members:
        require(max(wins.values(), default=0) < 2, 'Source series continued after a terminal score')
        match = read(f'od-{mid}.json')
        start, duration = match['start_time'], match['duration']
        sides = match['radiant_team_id'], match['dire_team_id']
        require(str(match['match_id']) == mid and match['series_id'] == native['series_id']
                and match['leagueid'] == league and match['series_type'] == 1
                and match['lobby_type'] == 1 and set(sides) == set(teams) and type(match['radiant_win']) is bool
                and type(start) is int and type(duration) is int and duration > 0
                and (previous_end is not None and previous_end <= start
                     or previous_end is None and native['start_time'] == start)
                and (start + duration) * 10**6 < cutoff, 'Donor series map identity, score or time differs')
        winner = match['radiant_team_id'] if match['radiant_win'] else match['dire_team_id']
        wins[winner] += 1
        previous_end = start + duration
    require([wins[team] for team in teams] == score, 'Per-map winners differ from the published result')
    return dict(status='complete_map_list', verification='valve_series_info_map_results_and_published_score',
                valveSeriesId=str(native['series_id']), bestOf=3, sourceMapIds=members,
                teamIds=teams, score=score, publishedSources=published['links'])


def verify_training(read, hashes, queue, revision, result, observations, clocks, context):
    maps, sources = context['maps'], context['sources']
    exact = {row['seriesId']: row for row in queue['exact']['partlyCovered']}
    selected, verified_sources = {}, {}
    proposed = dict(revision['series'])
    excluded = set(queue['excludedFromSharedHistory'])
    for sid, published in SOURCES.items():
        report, part = result[sid], exact[sid]
        mid = published['matchId']
        hit, = [row for row in report['candidates'] if row['matchId'] == mid]
        cutoff = int(part['cutoffAtUs'])
        require(mid in clocks[sid] and set(hit['matchingPairs']) == set(report['missingSignals']),
                'Chosen source does not cover the pre-cutoff gap')
        require(hit['tier'] == 'professional' or (sid == '1066267' and hit['leagueId'] == 18959
                                                 and hit['tier'] == 'excluded'),
                'No map-specific professional classification')
        donor, _, replay = replay_source(read, hashes, observations[mid], hit['leagueId'], report['serverBuild'])
        native = native_series(read, donor, hit['leagueId'])
        membership = confirmed_series(read, native, hit['leagueId'], published, cutoff)
        members = set(membership['sourceMapIds'])
        donor_series_key = json.dumps(['opendota', donor['seriesId']], separators=(',', ':'))
        require(members.isdisjoint(maps) and members.isdisjoint(excluded)
                and all(row['seriesKey'] != donor_series_key for row in sources['h2']['rows']),
                'Source maps or series overlap the frozen corpus')
        excluded.update(members)
        verified_sources[mid] = dict(membership=membership, serverBuild=replay['serverBuild'],
                                     openDotaTier=hit['tier'], processing=clocks[sid][mid],
                                     receiptSha256=donor['receiptSha256'], use='history_features')
        target_ids = part['targetIds']
        series_key = json.dumps(['opendota', sid], separators=(',', ':'))
        target_membership = context['state']['membership'][series_key]
        require(series_key not in proposed and target_membership['status'] == 'complete_map_list'
                and target_membership['sourceMapIds'] == target_ids and len(target_ids) == 2,
                'Target series is incomplete or already in training')
        results = {}
        for target, prior in zip(target_ids, part['allVerifiedLeagues'], strict=True):
            history = [maps[hid] for hid in prior['historyIds']]
            require(coverage(history, maps[target]) == prior, 'Prior map coverage differs')
            updated = coverage([*history, donor], maps[target])
            require(updated['covered'], 'Candidate does not cover the whole target series')
            results[target] = updated
        selected[sid] = dict(targetSeriesKey=series_key, membership=target_membership,
                             cutoffAt=report['window'][1], historySource=mid, targetCoverage=results)
        proposed[series_key] = target_ids
    guard, *other = [verify_boundaries(sources['h2'], revision, proposed, target_series=row['targetSeriesKey'],
                                       source_ids=excluded) for row in selected.values()]
    require(all(row == guard for row in other), 'Target fold boundaries differ')
    return selected, verified_sources, guard, dict(maps=sum(map(len, proposed.values())), wholeSeries=len(proposed))


def reserve_conflicts(read, hashes, result, observations, clocks):
    sid = '1068145'
    candidates = {row['matchId']: row for row in result[sid]['candidates']}
    corroboration = explorer_rows(read('explorer-reserve-members.json'))
    by_series = {}
    for row in corroboration:
        by_series.setdefault(row['series_id'], set()).add(row['match_id'])
    conflicts = {}
    for mid, (link, score) in RESERVE_CONFLICTS.items():
        hit = candidates[mid]
        require(mid in clocks[sid], 'Reserve clock differs')
        donor, _, replay = replay_source(read, hashes, observations[mid], hit['leagueId'], result[sid]['serverBuild'])
        native = native_series(read, donor, hit['leagueId'])
        require(set(native['match_ids']) == by_series[donor['seriesId']]
                and len(native['match_ids']) < sum(score), 'Review resolved reserve source membership')
        conflicts[mid] = dict(serverBuild=replay['serverBuild'], sourceMapIds=native['match_ids'],
                              publishedScore=score, publishedResult=link, reason='incomplete_source_map_list')
    return conflicts


def build(receipt_dir):
    queue, revision = read_pinned(*QUEUE), read_pinned(*REVISION)
    require(queue['trainingRevisionSha256'] == REVISION[1] and queue['trainingWholeSeries'] == revision['after']
            and queue['sourcePinsSha256'] == revision['sourcePinsSha256'] == digest(PINS.read_bytes())
            and queue['strictEligibleMaps'] == 0, 'Training baseline differs')
    hashes = {}

    def read(name):
        data = (receipt_dir / name).read_bytes()
        hashes[name] = digest(data)
        return json.loads(data)

    sources = load_sources()
    result, observations = screen(read, queue, sources)
    clocks = screen_clocks(read, result, observations)
    reserve = reserve_conflicts(read, hashes, result, observations, clocks)
    _, _, context, *_ = wallachia_cct_context()
    selected, donors, guard, totals = verify_training(read, hashes, queue, revision, result, observations, clocks, context)
    require(totals == {'maps': 200, 'wholeSeries': 95}, 'Unexpected training proposal')
    return dict(format='h3-final-external-history-v1', scope='previously_exposed_train_only',
                queueSha256=QUEUE[1], trainingRevisionSha256=REVISION[1], trainingWholeSeries=revision['after'],
                series=result, targetSeries=selected, verifiedSources=donors, reserveConflicts=reserve,
                possibleTrainingRevision=totals, independentBoundaries=guard, receiptSha256=hashes,
                strictEligibleMaps=0, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt_dir', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.receipt_dir), indent=2, allow_nan=False))
