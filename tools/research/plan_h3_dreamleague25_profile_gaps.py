"""Rank DreamLeague 25 development series by possible history before retrieving missing profiles."""

import argparse
from collections import Counter, defaultdict
from fractions import Fraction
import json
from pathlib import Path

from audit_h3_expansion import differences, index, inspect_history
from plan_h3_series_requests import EVENTS, expected_build, request_set
from plan_h3_wallachia7_history import joint_request
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague25_6336 import BASELINE as DISCOVERY, BUILD, CACHE, DOTABUFF, FILES, REPORT as REVIEW, TRACKER
from review_h3_dreamleague25_discovery import LEAGUE
from review_h3_dreamleague25_profiles import profile_context
from review_h3_dreamleague_6791 import historical_pool, read_archived_profile
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save


LAST = (REVIEW, 'a7b51464e1387d1f08d01cc0e87902711e14978bee3c2c01f20683135da26a13')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague25-profile-gaps.json')


def possible_history(target, pool, clocks, builds, build):
    timely, possible = inspect_history(target, pool, clocks)
    timely_ids = {row['matchId'] for row in timely}
    confirmed = [row for row in timely if builds.get(row['matchId']) == build]
    possible = [row for row in possible if row['matchId'] in timely_ids or row['matchId'] not in clocks]
    return confirmed, possible


def series_trial(targets, pool, clocks, builds, build):
    history = [possible_history(target, pool, clocks, builds, build) for target in targets]
    bounds = [coverage(possible, target) for target, (_, possible) in zip(targets, history, strict=True)]
    trial = None
    if all(bound['covered'] for bound in bounds):
        known, first_pool = history[0]
        known_ids = {row['matchId'] for row in known}
        alternatives, witnesses = joint_request(
            targets, known, [row for row in first_pool if row['matchId'] not in known_ids])
        if witnesses is not None:
            requests = request_set([row['matchId'] for row in targets], witnesses, builds, clocks)
            trial = dict(confirmedEarlyIds=sorted(known_ids), candidateEarlyIds=witnesses,
                         alternativesWithSameMapCount=alternatives,
                         headerIds=sorted(mid for kind, mid in requests if kind == 'header'),
                         possibleClockIds=sorted(mid for kind, mid in requests if kind == 'clock'))
    return bounds, trial


def rank_profile_gaps(state, rows, builds, clocks, profiles, league):
    meta = index(state['sources']['meta'])
    event_maps = {m['matchId']: m for m in state['sources']['history']['maps']
                  if meta[m['matchId']]['leagueId'] == league}
    starts = {mid: int(m['startedAtUs']) for mid, m in event_maps.items()}
    anchors = sorted(mid for mid in builds if mid in event_maps)
    intervals = state['sources']['requestBuildIntervals']
    hypothesis = {mid: expected_build(mid, starts, builds, anchors, {}, intervals) for mid in event_maps}
    membership = state['membership']
    groups = defaultdict(list)
    for row in state['targets']:
        if row['window'] == 'train' and row['id'] in event_maps:
            groups[row['series']].append(row['id'])

    pools = {}
    gaps = []
    skipped = Counter()
    for key, ids in sorted(groups.items()):
        series = membership[key]
        if series['status'] != 'complete_map_list' or set(series['sourceMapIds']) != set(ids):
            skipped['unverifiedWholeSeries'] += 1
            continue
        pending = [event_maps[mid] for mid in ids if not rows[mid]['complete']]
        if not pending:
            skipped['alreadyCovered'] += 1
            continue
        hypotheses = {hypothesis[mid] for mid in ids}
        if len(hypotheses) != 1 or None in hypotheses:
            skipped['noCommonBuildHypothesis'] += 1
            continue
        build, = hypotheses
        pending.sort(key=lambda row: (starts[row['matchId']], row['matchId']))
        if all(differences(profiles.get(build, {}), [
                [p['heroId'] for p in target['players'] if (p['slot'] >= 128) == dire]
                for dire in (False, True)]) is not None for target in pending):
            skipped['profileCoversDrafts'] += 1
            continue
        if build not in pools:
            pools[build] = [row for row in historical_pool(event_maps, builds, build=build)
                            if row['isPro'] is True and hypothesis[row['matchId']] == build
                            and membership.get(json.dumps(['opendota', row['seriesId']], separators=(',', ':')),
                                               {}).get('status') == 'complete_map_list']
        bounds, trial = series_trial(pending, pools[build], clocks, builds, build)
        coverage_rows = [
            dict(matchId=target['matchId'], observedBuild=builds.get(target['matchId']),
                 potentialHistoryMaps=len(bound['historyIds']), pairs=bound['pairs'],
                 heroesWithKills=bound['heroesWithKills'], covered=bound['covered'])
            for target, bound in zip(pending, bounds, strict=True)]
        gaps.append(dict(seriesId=series['valveSeriesId'], buildHypothesis=build, maps=coverage_rows,
                         coveredMaps=sum(row['covered'] for row in coverage_rows), sharedTrial=trial))

    def priority(gap):
        trial = gap['sharedTrial']
        targets = len(gap['maps'])
        cost = len(trial['headerIds']) + len(trial['possibleClockIds']) if trial else 0
        observed = sum(row['observedBuild'] is not None for row in gap['maps'])
        return (gap['coveredMaps'] != targets, trial is None, Fraction(cost, targets),
                -observed, -Fraction(gap['coveredMaps'], targets), gap['seriesId'])

    require(len(gaps) + sum(skipped.values()) == len(groups), 'Series denominator differs')
    return len(groups), dict(sorted(skipped.items())), sorted(gaps, key=priority)


def profile_gap_context():
    state, builds, clocks, profiles, *_ = profile_context()
    sources = state['sources']
    discovery, last = read_pinned(*DISCOVERY), read_pinned(*LAST)
    for report in (discovery, last):
        require(report['sourcePinsSha256'] == state['sourcePinsSha256'], 'Training corpus changed')
        add_observations({'historicalClocks': {}, **report}, builds, clocks)
    client, profile = read_archived_profile(
        sources, build=BUILD, cache=CACHE, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(last['profile'] == {**client, 'heroes': len(profile)} and BUILD not in profiles, 'Profile 6336 differs')
    profiles[BUILD] = profile
    audit, rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    coverage_before = training_whole_series(state, rows)
    require(coverage_before == last['trainingWholeSeries']['after']
            and audit['strictEligibleMaps'] == last['strictEligibleMaps']['after'], 'Prior coverage differs')
    return state, builds, clocks, profiles, audit, rows, coverage_before


def plan():
    state, builds, clocks, profiles, audit, rows, coverage_before = profile_gap_context()
    event, = [e for e in read_pinned(*EVENTS)['events'] if e['providerLeagueId'] == LEAGUE]
    total, skipped, gaps = rank_profile_gaps(state, rows, builds, clocks, profiles, event['leagueId'])
    possible = [gap for gap in gaps if gap['coveredMaps'] == len(gap['maps'])]
    first = next((gap for gap in possible if gap['sharedTrial'] is not None), None)
    return dict(format='h3-dreamleague25-profile-gap-plan-v1', scope='exposed_development_only', window='train',
                inputs={Path(path).as_posix(): digest for path, digest in (DISCOVERY, LAST, EVENTS)},
                sourcePinsSha256=state['sourcePinsSha256'], providerLeagueId=LEAGUE,
                observedSeries=total, excluded=skipped, missingProfileSeries=len(gaps),
                possibleWholeSeries=len(possible), rankedSeries=gaps, firstTrial=first,
                trainingWholeSeries={key: coverage_before[key] for key in ('maps', 'wholeSeries')},
                strictEligibleMaps=audit['strictEligibleMaps'], providerRequests=0,
                trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('write', 'verify'))
    result = plan()
    if parser.parse_args().mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published profile gap plan differs')
    print(json.dumps({key: result[key] for key in ('missingProfileSeries', 'possibleWholeSeries', 'firstTrial')}))
