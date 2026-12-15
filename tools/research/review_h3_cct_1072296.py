"""Verify archived CCT history for Wallachia 7 series 1072296."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_after_1072323 import FOLLOW_UP_SERIES, REVISION
from plan_h3_after_1088795 import verify_boundaries
from review_h3_blast6_6694 import verify_locator
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from review_h3_wallachia7_8719282248 import BRACKET_SHA, LEAGUE, pairs, utc
from review_h3_wallachia7_cross_event_6719 import inventory
from review_h3_wbt_8719768511 import QUEUE


CCT_LEAGUE = 19361
CCT_BRACKET_SHA = '484298e118eba763bad01f3242ffac2ea18d2642c4f54dcbb5a0521ba0480f31'
PUBLISHED = {
    'organizerCalendar': 'https://cctour.gg/calendar-dota2/',
    'professionalListing': 'https://www.dotabuff.com/esports/leagues/19361-cct-dota-2-season-2-south-america-series-3',
    'results': 'https://liquipedia.net/dota2/CCT/Season_2/South_America/3',
}
PUBLISHED_SERIES = {
    '8719745157': dict(seriesId='1071931', team1=9989179, team2=9678463, score=[0, 2],
                       maps=['8719654720', '8719745157']),
    '8719890458': dict(seriesId='1072011', team1=9081369, team2=9678463, score=[1, 2],
                       maps=['8719890458', '8719983202', '8720047149']),
}
FILES = {
    'od-8719745157.json': 'fa651116d462d19ee6df98b397acdc48c6b0627ba56e1f5772ff71edb715a031',
    'od-8719890458.json': '1368d7bd06a68f55453abd3c3648be806b3c2be320c390a242e6899c16a5f595',
    'stratz-8719745157.json': '3da84cb86448617206f53d7c614cea50a769a8624679b62ce809156f4ff5692e',
    'stratz-8719890458.json': '9291d85c8fadb61f40171c2891c42bb2dc9360206be17264d35520b26e9f568d',
    'replay-8719745157.json': '637885b153d1a63e58661381e26e5efc5351c0a0560f51d231f8d46a75fea8a2',
    'replay-8719890458.json': 'dca6ed963bca3f21346338685ce8791cde7fe8b40252921badd76a45c40bc1c7',
    'replay-8719890458-retry.json': 'ec39d6b0aa009343cce2a17c7227b7bad6bedb8e5f2cc660b8eb66a04b47d23b',
}


def bracket_nodes(groups):
    for group in groups:
        yield from group['nodes']
        yield from bracket_nodes(group['node_groups'])


def published_membership(bracket, published):
    sid = published['seriesId']
    membership = source_membership(bracket, set(published['maps']), sid, check_score=True)
    require(membership['status'] == 'complete_map_list' and membership['bestOf'] == 3
            and membership['sourceMapIds'] == published['maps'], 'CCT map list differs from the published series')
    node, = [node for node in bracket_nodes(bracket['node_groups']) if str(node['series_id']) == sid]
    require((node['team_id_1'], node['team_id_2']) == (published['team1'], published['team2'])
            and [node['team_1_wins'], node['team_2_wins']] == published['score'],
            'CCT teams or score differ from the published series')
    return {**membership, 'teamIds': [str(published['team1']), str(published['team2'])],
            'seriesScore': published['score']}


def source_evidence(mid, entry, players, target, candidate, bracket, receipts, build, cutoff):
    published = PUBLISHED_SERIES[mid]
    membership = published_membership(bracket, published)
    start, end = entry['start_time'], entry['start_time'] + entry['duration']
    require(entry['leagueid'] == candidate['providerLeagueId'] == CCT_LEAGUE
            and entry['series_id'] == published['seriesId'] and entry['tier'] == candidate['openDotaTier'] == 'excluded'
            and candidate['completedAt'] == utc(end) and end * 10**6 < cutoff, 'Different CCT archive entry')
    payload = receipts[f'od-{mid}.json']
    require({payload['radiant_team_id'], payload['dire_team_id']} == {published['team1'], published['team2']},
            'OpenDota teams differ from the CCT bracket')
    donor = dict(matchId=mid, seriesId=published['seriesId'], isPro=True,
                 startedAtUs=str(start * 10**6), completedAtUs=str(end * 10**6),
                 receiptSha256=FILES[f'od-{mid}.json'], players=players)
    url = verify_locator(donor, payload, league=str(CCT_LEAGUE))
    headers = [captured_header(mid, donor, receipt) for name, receipt in receipts.items()
               if name.startswith(f'replay-{mid}')]
    require(all(header['url'] == url for header in headers), 'Unbound CCT replay')
    confirmed, = [header for header in headers if header['serverBuild'] == build]
    clock = clock_row(donor, receipts[f'stratz-{mid}.json'], True, league=CCT_LEAGUE, version=183)
    require(processed_before(clock, cutoff), 'CCT stats were not ready before the Wallachia cutoff')
    matching = pairs(target, False) & (pairs(donor, False) | pairs(donor, True))
    require(matching and sorted(map(list, matching)) == candidate['radiantAllyPairs'],
            'CCT ally pair differs from the saved queue')
    return donor, dict(series=membership, serverBuild=confirmed['serverBuild'],
                       readyAt=utc(max(clock['parsedDateTime'], clock['statsDateTime'])), processing=clock,
                       replayStatuses=[header['httpStatus'] for header in headers],
                       completedAt=utc(end), radiantAllyPairs=sorted(map(list, matching)))


def build(archive_root, target_bracket, receipt_dir):
    queue, revision = read_pinned(*QUEUE), read_pinned(*REVISION)
    require(queue['trainingRevisionSha256'] == REVISION[1]
            and queue['sourcePinsSha256'] == revision['sourcePinsSha256'] == digest(PINS.read_bytes())
            and queue['trainingWholeSeries'] == revision['after'] == {'maps': 186, 'wholeSeries': 88}
            and queue['strictEligibleMaps'] == 0, 'Training baseline differs')
    scan = queue['externalPairScan']
    queued, = [row for row in queue['exact']['partlyCovered'] if row['seriesId'] == FOLLOW_UP_SERIES]
    cutoff = int(queued['cutoffAtUs'])
    require(scan['seriesId'] == FOLLOW_UP_SERIES and scan['build'] == queued['build'] == '6719'
            and scan['cutoffAt'] == utc(cutoff // 10**6), 'Wallachia scope differs')
    sources = load_sources()
    maps = index(sources['history']['maps'])
    entries, drafts = inventory(archive_root, maps, index(sources['meta']))
    target = maps[scan['targetId']]
    require(target['seriesId'] == FOLLOW_UP_SERIES and int(target['startedAtUs']) == cutoff,
            'Wallachia target identity differs')
    cct = read_pinned(receipt_dir / f'valve-league-{CCT_LEAGUE}.json', CCT_BRACKET_SHA)
    receipts = {name: read_pinned(receipt_dir / name, sha) for name, sha in FILES.items()}
    bracket = read_pinned(target_bracket, BRACKET_SHA)
    target_ids = queued['targetIds']
    target_membership = source_membership(bracket, set(target_ids), FOLLOW_UP_SERIES, check_score=True)
    require(cct['info']['league_id'] == CCT_LEAGUE and bracket['info']['league_id'] == LEAGUE
            and target_membership['status'] == 'complete_map_list'
            and target_membership['sourceMapIds'] == target_ids, 'Incomplete Valve membership')
    pool, facts = {}, {}
    for mid in PUBLISHED_SERIES:
        candidate, = [row for row in scan['candidates'] if row['matchId'] == mid]
        pool[mid], facts[mid] = source_evidence(mid, entries[mid], drafts[mid], target, candidate, cct,
                                               receipts, queued['build'], cutoff)
    source_ids = {mid for facts_row in facts.values() for mid in facts_row['series']['sourceMapIds']}
    require(source_ids.isdisjoint(maps), 'CCT source series already exists in the frozen history')
    series_key = json.dumps(['opendota', FOLLOW_UP_SERIES], separators=(',', ':'))
    require(series_key not in revision['series'], 'Wallachia series is already in the training revision')
    proposed = {**revision['series'], series_key: target_ids}
    boundaries = verify_boundaries(sources['h2'], revision, proposed, target_series=series_key, source_ids=source_ids)
    for mid, donor in pool.items():
        evaluated = {}
        for target_id, prior in zip(target_ids, queued['allVerifiedLeagues'], strict=True):
            history = [maps[existing] for existing in prior['historyIds']]
            require(coverage(history, maps[target_id]) == prior, 'Prior Wallachia history differs')
            evaluated[target_id] = coverage([*history, donor], maps[target_id])
        facts[mid]['targetCoverage'] = evaluated
    ready = sorted((mid for mid, fact in facts.items() if all(row['covered'] for row in fact['targetCoverage'].values())),
                   key=lambda mid: (datetime.fromisoformat(facts[mid]['readyAt']), mid))
    require(ready, 'CCT does not cover the whole Wallachia series')
    return dict(format='h3-wallachia7-cct-1072296-source-review-v1', scope='previously_exposed_train_only',
                queueSha256=QUEUE[1], trainingRevisionSha256=REVISION[1], trainingWholeSeries=revision['after'],
                strictEligibleMaps=0, targetSeriesId=FOLLOW_UP_SERIES, cutoffAt=scan['cutoffAt'],
                targetMembership=target_membership, independentBoundaries=boundaries,
                competition=dict(providerLeagueId=CCT_LEAGUE, openDotaTier='excluded', sources=PUBLISHED),
                sources=facts, preferredHistorySource=ready[0], alternativeHistorySources=ready[1:],
                possibleTrainingRevision=dict(maps=sum(map(len, proposed.values())), wholeSeries=len(proposed)),
                receiptsSha256={**FILES, 'cctValveLeague': CCT_BRACKET_SHA, 'wallachiaValveLeague': BRACKET_SHA},
                trainingRevisionCandidate=True, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    parser.add_argument('target_bracket', type=Path)
    parser.add_argument('receipt_dir', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.target_bracket, args.receipt_dir), indent=2, allow_nan=False))
