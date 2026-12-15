"""Rank remaining whole H3 development series against pinned sources."""

import argparse
from collections import Counter, defaultdict
from functools import cache
from itertools import combinations
import json
from pathlib import Path

from audit_h3_expansion import differences, exact_profiles, index
from collect_h3_replay_batch import BASELINES, BUILD, CLIENT, DOTABUFF, FILES, TRACKER, verified_donor
from plan_h3_dreamleague25_profile_gaps import LAST as DREAMLEAGUE_6336, possible_history, profile_gap_context
from plan_h3_series_requests import EVENTS, expected_build, request_set
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague25_profiles import LATEST as DREAMLEAGUE_6312, archive_time
from review_h3_dreamleague_6791 import historical_pool, read_archived_profile
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save


LAST = (Path('docs/evidence/s3-04-h3-dreamleague25-6332-952663.json'),
        '7aa00bdd4181552a5ec49cd76eb55b519a23da09f09a6d6d193c4aa7f038d266')
BLAST_6697 = (Path('docs/evidence/s3-04-h3-blast6-6697.json'),
              '6f5395682edf5dc9761ec2bb5c62d0434ecdbe139683ff724c02cc5931a95421')
BIRMINGHAM_6726 = (Path('docs/evidence/s3-04-h3-birmingham-6726.json'),
                   '06448fd509b354a45b2d7d9e7eb66b4dd89a25af9a441f59aeff84631e4423c2')
REPORT = Path('docs/evidence/s3-04-h3-training-follow-up-20261215.json')
REPORT_AFTER_BIRMINGHAM = Path('docs/evidence/s3-04-h3-training-follow-up-after-1078602.json')
REPORT_AFTER_1078668 = Path('docs/evidence/s3-04-h3-training-follow-up-after-1078668.json')
REPORT_AFTER_951274 = Path('docs/evidence/s3-04-h3-training-follow-up-after-951274.json')
REPORT_AFTER_1065857 = Path('docs/evidence/s3-04-h3-training-follow-up-after-1065857.json')
REPORT_AFTER_1065959 = Path('docs/evidence/s3-04-h3-training-follow-up-after-1065959.json')
REPORT_AFTER_1065903 = Path('docs/evidence/s3-04-h3-training-follow-up-after-1065903.json')
REPORTS_BY_AFTER = {'1078602': REPORT_AFTER_BIRMINGHAM, '1078668': REPORT_AFTER_1078668,
                    '951274': REPORT_AFTER_951274, '1065857': REPORT_AFTER_1065857, '1065959': REPORT_AFTER_1065959,
                    '1065903': REPORT_AFTER_1065903}
MAX_SUPPLEMENTS = 3


def minimum_request_plan(targets, known, possible, builds, clocks, locator_missing, *,
                         max_supplements=MAX_SUPPLEMENTS):
    target_ids = [row['matchId'] for row in targets]
    known_ids = {row['matchId'] for row in known}
    optional = [row for row in possible if row['matchId'] not in known_ids]
    optional.sort(key=lambda row: (int(row['completedAtUs']), row['matchId']))
    best, best_score = None, None
    for count in range(max_supplements + 1):
        for selected in combinations(optional, count):
            ids = [row['matchId'] for row in selected]
            requests = request_set(target_ids, ids, builds, clocks)
            headers = sorted(mid for kind, mid in requests if kind == 'header')
            clocks_needed = sorted(mid for kind, mid in requests if kind == 'clock')
            locators = [mid for mid in headers if locator_missing(mid)]
            score = (len(requests) + len(locators), len(clocks_needed), count,
                     tuple((int(row['completedAtUs']), row['matchId']) for row in reversed(selected)))
            if best_score is not None and score >= best_score:
                continue
            if all(coverage([*known, *selected], target)['covered'] for target in targets):
                best_score = score
                best = dict(confirmedEarlyIds=sorted(known_ids), candidateEarlyIds=ids,
                            headerIds=headers, possibleClockIds=clocks_needed, missingLocatorIds=locators,
                            sourceChecks=score[0])
    return best


def profile_search_intervals(sources, latest):
    build_starts = {
        '6312': read_pinned(*DREAMLEAGUE_6312)['client'],
        BUILD: latest['profile'],
        '6336': read_pinned(*DREAMLEAGUE_6336)['profile'],
        '6697': read_pinned(*BLAST_6697)['client'],
    }
    intervals = dict(sources.get('requestBuildIntervals', {}))
    for build, profile in build_starts.items():
        require(profile['build'] == build, 'Different archived client')
        start = archive_time(max(profile['steamTrackingCommitAt'], profile['dotabuffCommitAt']))
        intervals[build] = (start, 2**63 - 1)
    intervals['6726'] = read_pinned(*BIRMINGHAM_6726)['requestWindowUs']
    return intervals


def rank(state, rows, builds, clocks, profiles, intervals, catalogue, archive_root, *,
         profile_gaps=None, league_scope=None, frozen_locators=None, receipt_builds=None,
         max_supplements=MAX_SUPPLEMENTS):
    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    events = {event['leagueId']: event for event in catalogue['events']}
    starts = {mid: int(row['startedAtUs']) for mid, row in maps.items()}
    lookback_us = sources['rules']['history']['lookbackDays'] * 86400 * 10**6
    wall = sources['wallachia-full-client']
    versions = {row['revision']: row['name'].removeprefix('Client ') for row in wall['revisions']}
    dated = {row['matchId']: versions[row['clientRevision']] for row in wall['maps']}
    planning_builds = {**(receipt_builds or {}), **builds}
    anchors = defaultdict(list)
    for mid in planning_builds:
        anchors[meta[mid]['leagueId']].append(mid)
    membership = state['membership']

    @cache
    def hypothesis(mid):
        return expected_build(mid, starts, planning_builds, anchors[meta[mid]['leagueId']], dated, intervals)

    @cache
    def pool(build):
        return [row for row in historical_pool(maps, builds, build=build)
                if row['isPro'] is True and hypothesis(row['matchId']) == build
                and (league_scope is None or meta[row['matchId']]['leagueId'] == league_scope)
                and starts[row['matchId']] >= intervals.get(build, (0,))[0]
                and verified_donor(membership, row, None)]

    @cache
    def locator_missing(mid):
        if frozen_locators is not None:
            return mid not in frozen_locators
        league = int(events[meta[mid]['leagueId']]['providerLeagueId'])
        try:
            archived_replay_url(maps[mid], league, archive_root=archive_root)
        except ValueError as error:
            if str(error) != f'Missing pinned map receipt: {mid}':
                raise
            return True
        return False

    groups = defaultdict(list)
    for row in state['targets']:
        if row['window'] == 'train' and (league_scope is None or meta[row['id']]['leagueId'] == league_scope):
            groups[row['series']].append(row['id'])
    candidates, excluded = [], Counter()
    for key, ids in sorted(groups.items()):
        series = membership[key]
        if series['status'] != 'complete_map_list' or set(series['sourceMapIds']) != set(ids):
            excluded['unverifiedWholeSeries'] += 1
            continue
        ids.sort(key=lambda mid: (starts[mid], mid))
        pending = [maps[mid] for mid in ids if not rows[mid]['complete']]
        if not pending:
            excluded['alreadyCovered'] += 1
            continue
        common = {hypothesis(mid) for mid in ids}
        if len(common) != 1 or None in common:
            excluded['noCommonBuildHypothesis'] += 1
            continue
        build, = common
        if build == BUILD:
            excluded['previousBuild'] += 1
            continue
        sides = [[[p['heroId'] for p in row['players'] if (p['slot'] >= 128) == dire]
                  for dire in (False, True)] for row in pending]
        profile_missing = any(differences(profiles.get(build, {}), draft) is None for draft in sides)
        if profile_missing:
            excluded['missingClientProfile'] += 1
            if profile_gaps is None:
                continue
        oldest = starts[ids[-1]] - lookback_us
        early_pool = (row for row in pool(build) if starts[row['matchId']] >= oldest)
        known, possible = possible_history(maps[ids[0]], early_pool, clocks, builds, build)
        covered = [target['matchId'] for target in pending if coverage(possible, target)['covered']]
        whole_history_possible = len(covered) == len(pending)
        trial = (minimum_request_plan(pending, known, possible, builds, clocks, locator_missing,
                                      max_supplements=max_supplements)
                 if whole_history_possible else None)
        event = events[meta[ids[0]]['leagueId']]
        series_row = dict(seriesId=series['valveSeriesId'], providerLeagueId=event['providerLeagueId'],
                          event=event['name'].strip(), bestOf=series['bestOf'], targets=ids,
                          pending=[row['matchId'] for row in pending], buildHypothesis=build,
                          observedTargetBuilds={mid: builds.get(mid) for mid in ids},
                          earliestTargetAtUs=maps[ids[0]]['startedAtUs'])
        if profile_missing:
            profile_gaps.append(dict(series_row, profileStatus='incompleteHeroes' if build in profiles else 'missingBuild',
                                     potentialCoveredMaps=covered, confirmedHistoryCount=len(known),
                                     potentialHistoryCount=len(possible), trial=trial))
            continue
        if trial is None:
            reason = 'needsMoreSupplementalMaps' if whole_history_possible else 'insufficientPotentialHistory'
            excluded[reason] += 1
            continue
        candidates.append(dict(series_row, **trial))
    require(len(groups) == sum(excluded.values()) + len(candidates), 'Training series denominator differs')
    candidates.sort(key=lambda row: (row['sourceChecks'], -len(row['pending']), int(row['earliestTargetAtUs']),
                                     row['providerLeagueId'], row['seriesId']))
    return len(groups), dict(sorted(excluded.items())), candidates


def training_follow_up_context():
    state, builds, clocks, profiles, *_ = profile_gap_context()
    sources = state['sources']
    pins = (*BASELINES['952377'], LAST)
    for pin in pins:
        latest = read_pinned(*pin)
        require(latest['sourcePinsSha256'] == state['sourcePinsSha256'], 'Training source set changed')
        add_observations(latest, builds, clocks)
    client, profile = read_archived_profile(sources, build=BUILD, cache=CLIENT, hashes=FILES,
                                             tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(latest['profile'] == {**client, 'heroes': len(profile)}, 'Archived profile differs')
    profiles[BUILD] = profile
    audit, rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    baseline = training_whole_series(state, rows)
    require(baseline == latest['trainingWholeSeries']['after']
            and audit['strictEligibleMaps'] == latest['strictEligibleMaps'], 'Prior coverage differs')
    return state, builds, clocks, profiles, audit, rows, baseline, latest, pins


def plan(archive_root, after=None):
    if after is None:
        state, builds, clocks, profiles, audit, rows, baseline, latest, pins = training_follow_up_context()
    else:
        from prepare_h3_training_collection import collection_context

        state, builds, clocks, profiles, audit, rows, baseline, pins = collection_context(after)
        latest = read_pinned(*LAST)
    sources = state['sources']
    names = {hero['name']: hero['id'] for key, table in sources.items()
             if key.startswith('cat-') for hero in table.values()}
    profiles = {**exact_profiles(sources, names), **profiles}
    intervals = profile_search_intervals(sources, latest)
    if after in ('1065857', '1065959', '1065903'):
        from prepare_h3_training_collection import CHECKED_1065857

        client = read_pinned(*CHECKED_1065857)['archiveProfile']
        window = client['requestSearchWindow']
        intervals[client['build']] = (archive_time(window['startAt']), archive_time(window['endAt']))
    total, excluded, candidates = rank(state, rows, builds, clocks, profiles, intervals,
                                       read_pinned(*EVENTS), archive_root)
    inputs = {Path(path).as_posix(): checksum for path, checksum
              in (*pins, EVENTS, DREAMLEAGUE_6312, DREAMLEAGUE_6336, BLAST_6697, BIRMINGHAM_6726)}
    return dict(format='h3-training-follow-up-plan-v1', inputs=inputs, scope='exposed_development_only',
                window='train', sourcePinsSha256=state['sourcePinsSha256'], observedSeries=total, excluded=excluded,
                maxSupplementalMaps=MAX_SUPPLEMENTS, rankedSeries=candidates,
                firstTrial=candidates[0] if candidates else None,
                trainingWholeSeries={key: baseline[key] for key in ('maps', 'wholeSeries')},
                strictEligibleMaps=audit['strictEligibleMaps'], providerRequests=0,
                trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    parser.add_argument('--after', choices=REPORTS_BY_AFTER)
    args = parser.parse_args()
    result = plan(args.archive_root, args.after)
    report = REPORTS_BY_AFTER.get(args.after, REPORT)
    if args.mode == 'write':
        save(report, result)
    else:
        require(result == json.loads(report.read_bytes()), 'Published follow-up queue differs')
    print(json.dumps({key: result[key] for key in ('observedSeries', 'excluded', 'firstTrial')}))
