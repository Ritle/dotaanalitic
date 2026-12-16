"""Rank whole-series H3 development-test recovery from frozen evidence."""

import argparse
from collections import Counter, defaultdict
from functools import cache
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, inspect_history
from build_h3_development_tables import DAY_US, EVIDENCE, micros, profile_values, validate_history
from collect_h3_replay_batch import verified_donor
from plan_h3_after_1072296 import REVISION, wallachia_cct_context
from plan_h3_dreamleague25_profile_gaps import possible_history
from plan_h3_series_requests import EVENTS
from plan_h3_training_follow_up import minimum_request_plan
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_dreamleague29_validation import TABLE, draft_sides
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import coverage
from review_h3_late_pilot_builds import read_pinned, require


WINDOW = 'development_test'
LATE = (EVIDENCE / 's3-04-h3-wallachia-three-series.json',
        'dd4e6a4d31e0c2691465dd32a35531abfae41ed4aed181c9c1da3e0520ae6f21')


def count(groups):
    return dict(maps=sum(map(len, groups.values())), wholeSeries=len(groups))


def partition(baseline, maps, membership, leagues):
    groups, exclusions = defaultdict(list), []
    for mid, row in baseline.items():
        if row['nominalWindow'] == WINDOW and row['pairedEligible']:
            require(maps[mid]['isPro'] is True and row['seriesKey'] == json.dumps(
                ['opendota', maps[mid]['seriesId']], separators=(',', ':')), 'Late target identity differs')
            groups[row['seriesKey']].append(maps[mid])
    complete = {}
    for key, targets in sorted(groups.items()):
        targets.sort(key=lambda row: (int(row['startedAtUs']), row['matchId']))
        ids = [row['matchId'] for row in targets]
        league, = {leagues[mid] for mid in ids}
        proof = membership[key]
        source_ids = proof.get('sourceMapIds', [])
        if proof['status'] == 'complete_map_list' and ids == source_ids:
            complete[key] = targets
        else:
            exclusions.append(dict(seriesKey=key, leagueId=league, observedMapIds=ids,
                                   sourceMapIds=source_ids, status=proof['status']))
    return groups, complete, exclusions


def plan(provider_root):
    _, _, context, _, builds, clocks, profiles, _, scoped = wallachia_cct_context()
    sources, maps = context['sources'], context['maps']
    membership = context['state']['membership']
    pins = digest(PINS.read_bytes())
    common, late, catalogue = (read_pinned(*pin) for pin in (TABLE, LATE, EVENTS))
    require(pins == common['inputs'][PINS.name] == late['sourcePinsSha256']
            and not sources['h2']['independentTest'] and not sources['h2']['syntheticOnly']
            and common['strictEligibleMaps'] == late['strictEligibleMaps'] == 0,
            'Late source scope differs')
    baseline = index(sources['h2']['rows'])
    leagues = {row['matchId']: row['leagueId'] for row in sources['meta']}
    events = {row['leagueId']: row for row in catalogue['events']}
    observed, groups, exclusions = partition(baseline, maps, membership, leagues)
    require(count(groups) == dict(maps=common['windows'][WINDOW]['h2Eligible']['mapsInWholeSeries'],
                                  wholeSeries=common['windows'][WINDOW]['h2Eligible']['wholeSeries']),
            'Full late series denominator differs')

    wall = sources['wallachia-full-client']
    client_builds = {row['revision']: row['name'].removeprefix('Client ') for row in wall['revisions']}
    hints = {row['matchId']: client_builds[row['clientRevision']] for row in wall['maps']}
    refs = [(micros(row['commit']['committer']['date']), row['sha']) for row in sources['refs']]
    previous = index([row for row in common['rows'] if row['window'] == WINDOW])
    all_donors = historical_pool(maps, {}, build=None)
    require(all(row['matchId'] not in scoped for row in all_donors), 'Scoped history leaked')

    @cache
    def pool(build):
        return [row for row in all_donors if row['isPro'] is True
                and builds.get(row['matchId'], hints.get(row['matchId'])) == build]

    @cache
    def receipt_sha(mid):
        try:
            league = int(events[leagues[mid]]['providerLeagueId'])
            raw, _ = archived_replay_receipt(maps[mid], league, archive_root=provider_root)
        except ValueError as error:
            if str(error) != f'Missing pinned map receipt: {mid}':
                raise
            return None
        return digest(raw)

    def has_profile(target, build):
        h2 = baseline[target['matchId']]
        ref = next(sha for at, sha in refs if at < int(target['startedAtUs']))
        return profile_values(profiles, build, draft_sides(target, h2['teamASide']), sources['cat-' + ref]) is not None

    verified, queue, unplanned = {}, [], Counter()
    recovery_checks = {}
    for key, targets in groups.items():
        first = targets[0]
        ids = [row['matchId'] for row in targets]
        cutoff = first['startedAtUs']
        oldest = int(targets[-1]['startedAtUs']) - 90 * DAY_US
        exact_coverage = {}
        for target in targets:
            mid = target['matchId']
            build = builds.get(mid)
            if build and has_profile(target, build):
                exact, _ = inspect_history(first, (row for row in pool(build)
                                                    if int(row['startedAtUs']) >= oldest
                                                    and builds.get(row['matchId']) == build), clocks)
                validate_history(exact, first, key, build, builds, clocks, {})
                exact_coverage[mid] = coverage(exact, target)
        if all(exact_coverage.get(mid, {}).get('covered', False) for mid in ids):
            verified[key] = ids
            for mid in ids:
                recovery_checks[mid] = exact_coverage[mid]['historyIds']
            continue
        planned_builds = {builds.get(mid, hints.get(mid)) for mid in ids}
        if len(planned_builds) != 1 or None in planned_builds:
            unplanned['noSharedBuildHypothesis'] += 1
            continue
        build, = planned_builds
        if not all(has_profile(target, build) for target in targets):
            unplanned['missingClientProfile'] += 1
            continue
        candidates = [row for row in pool(build) if int(row['startedAtUs']) >= oldest
                      and (builds.get(row['matchId']) == build and row['matchId'] in clocks
                           or verified_donor(membership, row, first['seriesId']))]
        known, possible = possible_history(first, candidates, clocks, builds, build)
        if not all(coverage(possible, target)['covered'] for target in targets):
            unplanned['insufficientPossibleHistory'] += 1
            continue
        requests = minimum_request_plan(targets, known, possible, builds, clocks,
                                        lambda mid: receipt_sha(mid) is None, max_supplements=2)
        if requests is None:
            unplanned['moreThanTwoAdditionalHistoryMaps'] += 1
            continue
        require(requests['sourceChecks'] > 0, 'Late queue contains a complete series')
        queue.append(dict(seriesKey=key, providerLeagueId=events[leagues[ids[0]]]['providerLeagueId'],
                          buildHypothesis=build, targetMapIds=ids, cutoffAtUs=cutoff,
                          **requests, archivedLocatorSha256={mid: receipt_sha(mid) for mid in requests['headerIds']}))

    verified_ids = set(recovery_checks)
    require(previous.keys() <= verified_ids and all(
        set(row['historyIds']) <= set(recovery_checks[mid]) for mid, row in previous.items()),
        'Existing common rows lost their archived history')
    require(len(groups) == len(queue) + len(verified) + sum(unplanned.values()), 'Late queue denominator differs')
    queue.sort(key=lambda row: (row['sourceChecks'], len(row['possibleClockIds']), -len(row['targetMapIds']),
                                int(row['cutoffAtUs']), row['seriesKey']))
    by_event = {}
    for league in sorted({leagues[targets[0]['matchId']] for targets in observed.values()}):
        event = events[league]
        observed_here = {key: targets for key, targets in observed.items() if leagues[targets[0]['matchId']] == league}
        by_event[event['providerLeagueId']] = dict(name=event['name'].strip(), observed=count(observed_here),
            completeBracket=count({key: groups[key] for key in observed_here if key in groups}),
            verified=count({key: verified[key] for key in observed_here if key in verified}))
    floors = sources['floors']['sampleFloors']
    return dict(format='h3-late-recovery-queue-v1', scope=common['scope'], window=WINDOW,
                observed=count(observed), completeBracket=count(groups), common=count(verified),
                newVerifiedMapIds=sorted(verified_ids - previous.keys()),
                verifiedSeries=verified, membershipExclusions=exclusions, unplanned=dict(sorted(unplanned.items())),
                events=by_event, queue=queue,
                twoDonorQueuePotential=dict(maps=sum(len(row['targetMapIds']) for row in queue), wholeSeries=len(queue)),
                nextSeries=next((row['seriesKey'] for row in queue if not row['missingLocatorIds']), None),
                missingMaps=max(0, floors['developmentTestMaps'] - len(verified_ids)),
                missingSeries=max(0, floors['developmentTestSeries'] - len(verified)),
                strictEligibleMaps=0, providerRequests=0, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**{Path(path).name: sha for path, sha in (TABLE, LATE, EVENTS, REVISION)}, PINS.name: pins})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    print(json.dumps(plan(parser.parse_args().provider_root), indent=2, allow_nan=False))
