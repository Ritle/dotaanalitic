"""Rebuild the DreamLeague 29 validation rows with one pre-series history cutoff."""

import argparse
from collections import Counter, defaultdict
from functools import cache
import json
from pathlib import Path
import subprocess

from audit_h3_expansion import PINS, digest, exact_profiles, index, inspect_history, load_sources
from build_h3_development_tables import (
    BASE_FEATURES, BRIDGE, DAY_US, EVIDENCE, PROFILE_ORDER, micros, profile_values, project_history, validate_history,
)
from freeze_h3_1065960_training_revision import canonical
from plan_h3_series_requests import EVENTS
from plan_h3_training_follow_up import minimum_request_plan
from review_h3_birmingham_1078322 import add_observations
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC
from review_h3_dreamleague_6791 import LATEST, historical_pool, read_archived_profile
import review_h3_dreamleague_6791 as client_6791
from review_h3_dreamleague_6791_queue import BASE, PROFILE
import review_h3_dreamleague_6792 as client_6792
from review_h3_dreamleague_validation_packet import PACKETS
from review_h3_ewc_calibration_batch import BASELINE, CLIENT, VALIDATION, prior_evidence
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require


LEAGUE, CORPUS_LEAGUE = '19696', '1533'
RESTORED = '["opendota","1097428"]'
DONOR = '8810452708'
DONOR_CLOCK = '954fad120d3e591f57a592f8a4d21be6edbf36f58fb94ee73e3a8eb5580bd46e'
TABLE = (EVIDENCE / 's3-04-h3-common-development-tables.json',
         'dc0066c18bfe743e4b379384a9b954e40dd914b2b01d1b8481497778c7bf1f49')
LAST = (client_6792.REPORT, 'f1d4a0e038e23908c44c38031ec451c22ba93cb9501bfb088aa7c967261823e1')
BRACKET = ('h2-membership-valve-20261123/19696.json',
           'beac74abaccc19af2e26c9870ee05e2b75ff15c99d521cb63cd5ac3d5927ba8d')
OBSERVATIONS = (*PACKETS['1097371-alternate'].prior, BASE, client_6792.REPLAYS)


def load_evidence(archive_root, client_root, final):
    sources = load_sources(archive_root / '.tools')
    builds, clocks, _ = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    for pin in OBSERVATIONS:
        add_observations(read_pinned(*pin), builds, clocks)
    add_observations(dict(headers={}, historicalClocks=final['historicalClocks']), builds, clocks)
    names = {hero['name']: hero['id'] for key, catalogue in sources.items()
             if key.startswith('cat-') for hero in catalogue.values()}
    profiles = exact_profiles(sources, names)
    starts = {row['commit']['message'].removeprefix('Client '): micros(row['commit']['committer']['date'])
              for row in sources['mayRefs']}
    client_proofs = {}
    for module, expected in ((client_6791, read_pinned(*PROFILE)['client']), (client_6792, final['client'])):
        build = module.BUILD
        proof, profiles[build] = read_archived_profile(
            sources, build=build, cache=client_root / f'h3-dreamleague-{build}', hashes=module.FILES,
            tracker_revision=module.TRACKER, dotabuff_revision=module.DOTABUFF)
        proof['matches6790'] = proof['resource']['sha256'] == digest(sources['6790'])
        require(proof == expected, 'DreamLeague profile proof differs')
        client_proofs[build] = proof
        starts[build] = min(micros(proof[key]) for key in ('steamTrackingCommitAt', 'dotabuffCommitAt'))
    later = [read_pinned(client_root / 'h3-dreamleague-6792' / name, client_6792.FILES[name])
             for name in ('tracker-commits.json', 'dotabuff-commits.json')]
    starts['6793'] = min(micros(row['commit']['committer']['date']) for commits in later for row in commits
                         if row['commit']['message'].startswith('6793 |') or row['commit']['message'] == 'Client 6793')
    intervals = {build: (start, starts[str(int(build) + 1)]) for build, start in starts.items() if build != '6793'}
    return sources, builds, clocks, profiles, intervals, client_proofs


def group_maps(maps, meta, baseline, bracket):
    source_groups, targets = defaultdict(set), defaultdict(list)
    for mid, row in maps.items():
        if meta[mid]['leagueId'] != CORPUS_LEAGUE or row['isPro'] is not True:
            continue
        source_groups[row['seriesId']].add(mid)
        h2 = baseline.get(mid, {})
        if h2.get('nominalWindow') == 'validation' and h2['pairedEligible']:
            require(json.loads(h2['seriesKey']) == ['opendota', row['seriesId']], 'H2 series identity differs')
            targets[h2['seriesKey']].append(mid)
    complete_sources = {mid for sid, ids in source_groups.items()
                        if source_membership(bracket, ids, sid, check_score=True)['status'] == 'complete_map_list'
                        for mid in ids}
    complete_targets = {}
    for key, ids in sorted(targets.items()):
        proof = source_membership(bracket, ids, json.loads(key)[1], check_score=True)
        if proof['status'] != 'complete_map_list':
            continue
        ordered = sorted((maps[mid] for mid in ids), key=lambda row: (int(row['startedAtUs']), row['matchId']))
        require([row['matchId'] for row in ordered] == proof['sourceMapIds'], 'Valve chronology differs')
        complete_targets[key] = ordered
    return targets, complete_targets, complete_sources


def draft_sides(target, side):
    require(side in ('radiant', 'dire'), 'Unknown H2 team side')
    sides = [[p['heroId'] for p in target['players'] if (p['slot'] >= 128) == dire] for dire in (False, True)]
    return sides if side == 'radiant' else sides[::-1]


def validation_rows(groups, maps, baseline, sources, builds, clocks, profiles):
    pools = defaultdict(list)
    for mid, build in builds.items():
        pools[build].append(maps[mid])
    refs = [(micros(row['commit']['committer']['date']), row['sha']) for row in sources['refs']]
    ready, gaps = {}, {}
    for key, targets in groups.items():
        first = targets[0]
        cutoff = int(first['startedAtUs'])
        oldest = int(targets[-1]['startedAtUs']) - 90 * DAY_US
        common, missing = [], {}
        for target in targets:
            mid = target['matchId']
            h2 = baseline[mid]
            started = int(target['startedAtUs'])
            require(micros(h2['startedAt']) == started and set(h2['inputs']) == set(BASE_FEATURES), 'H2 feature inputs differ')
            build = builds.get(mid)
            if build is None:
                missing[mid] = 'missing_target_build'
                continue
            sides = draft_sides(target, h2['teamASide'])
            ref = next(sha for at, sha in refs if at < started)
            profile = profile_values(profiles, build, sides, sources['cat-' + ref])
            if profile is None:
                missing[mid] = 'missing_client_profile'
                continue
            history, _ = inspect_history(first, (row for row in pools[build]
                                                if int(row['startedAtUs']) >= oldest), clocks)
            validate_history(history, first, key, build, builds, clocks, {})
            measured = coverage(history, target)
            if not measured['covered']:
                missing[mid] = dict(reason='insufficient_history_before_series', coverage=measured)
                continue
            common.append(dict(matchId=mid, seriesKey=key, window='validation', startedAt=h2['startedAt'],
                               teamASide=h2['teamASide'], serverBuild=build, featureHistoryCutoffAtUs=str(cutoff),
                               catalogueRevision=ref, teamA=sorted(sides[0]), teamB=sorted(sides[1]),
                               historyIds=measured['historyIds'], h2=[h2['inputs'][name] for name in BASE_FEATURES],
                               profiles=profile))
        if missing:
            gaps[key] = missing
        else:
            ready[key] = common
    return ready, gaps


def rank(groups, complete_sources, maps, builds, clocks, profiles, intervals, provider_root):
    def hypothesis(row):
        mid, at = row['matchId'], int(row['startedAtUs'])
        return builds.get(mid) or next((build for build, (start, end) in intervals.items() if start <= at < end), None)

    @cache
    def pool(build):
        return [row for row in historical_pool({mid: maps[mid] for mid in sorted(complete_sources)}, builds, build=build)
                if hypothesis(row) == build]

    @cache
    def locator_missing(mid):
        try:
            archived_replay_url(maps[mid], int(LEAGUE), archive_root=provider_root)
        except ValueError as error:
            if str(error) != 'Missing pinned map receipt: ' + mid:
                raise
            return True
        return False

    plans, excluded = [], Counter()
    for key, targets in groups.items():
        candidates = {hypothesis(row) for row in targets}
        if len(candidates) != 1 or None in candidates:
            excluded['noSingleBuildHypothesis'] += 1
            continue
        build, = candidates
        if build not in profiles:
            excluded['profileUnavailable'] += 1
            continue
        oldest = int(targets[-1]['startedAtUs']) - 90 * DAY_US
        timely, possible = inspect_history(targets[0], (row for row in pool(build)
                                                        if int(row['startedAtUs']) >= oldest), clocks)
        known = [row for row in timely if builds.get(row['matchId']) == build]
        eligible = [row for row in possible if row in known or row['matchId'] not in clocks]
        if not all(coverage(eligible, target)['covered'] for target in targets):
            excluded['sameEventCoverageGap'] += 1
            continue
        plan = minimum_request_plan(targets, known, eligible, builds, clocks, locator_missing, max_supplements=2)
        if plan is None:
            excluded['aboveTwoDonors'] += 1
            continue
        plans.append(dict(seriesKey=key, buildHypothesis=build, targetMapIds=[row['matchId'] for row in targets],
                          cutoffAtUs=targets[0]['startedAtUs'], **plan))
    return sorted(plans, key=lambda row: (row['sourceChecks'], len(row['possibleClockIds']), row['seriesKey'])), dict(excluded)


def materialize(ready, maps):
    common = sorted((row for members in ready.values() for row in members), key=lambda row: (row['startedAt'], row['matchId']))
    history = {mid: project_history(maps[mid]) for mid in {mid for row in common for mid in row['historyIds']}}
    computed = subprocess.run(
        ['node', '--disable-warning=ExperimentalWarning', '--experimental-strip-types', str(BRIDGE)],
        input=canonical(dict(history=history, common=common, h2Order=BASE_FEATURES, profileOrder=PROFILE_ORDER)),
        capture_output=True, timeout=60, check=True)
    result = json.loads(computed.stdout)
    require([row['matchId'] for row in result['rows']] == [row['matchId'] for row in common], 'Materialization changed scope')
    return result


def build(archive_root, provider_root, client_root, clock_cache):
    table, final, catalogue = (read_pinned(*pin) for pin in (TABLE, LAST, EVENTS))
    pins = digest(PINS.read_bytes())
    require(table['inputs'][PINS.name] == final['sourcePinsSha256'] == pins
            and table['strictEligibleMaps'] == final['strictEligibleMaps'] == 0, 'Validation baseline differs')
    require(any(row['leagueId'] == CORPUS_LEAGUE and row['providerLeagueId'] == LEAGUE for row in catalogue['events']),
            'DreamLeague league mapping differs')
    sources, builds, clocks, profiles, intervals, client_proofs = load_evidence(archive_root, client_root, final)
    require(sources['h2']['independentTest'] is False and sources['h2']['syntheticOnly'] is False, 'Invalid H2 cohort')
    maps, meta, baseline = index(sources['history']['maps']), index(sources['meta']), index(sources['h2']['rows'])
    bracket = read_pinned(provider_root / BRACKET[0], BRACKET[1])
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    observed, groups, complete_sources = group_maps(maps, meta, baseline, bracket)
    previous, gaps = validation_rows(groups, maps, baseline, sources, builds, clocks, profiles)
    before_queue, before_exclusions = rank({key: groups[key] for key in gaps}, complete_sources,
                                           maps, builds, clocks, profiles, intervals, provider_root)
    first = before_queue[0]
    require(first['seriesKey'] == RESTORED and first['sourceChecks'] == 1
            and first['possibleClockIds'] == [DONOR] and builds[DONOR] == '6788' and DONOR not in clocks,
            'Cheapest validation candidate differs')
    cutoff = int(groups[RESTORED][0]['startedAtUs'])
    clock = clock_row(maps[DONOR], read_pinned(clock_cache / f'stratz-{DONOR}.json', DONOR_CLOCK),
                      earlier=True, league=int(LEAGUE), version=187)
    require(processed_before(clock, cutoff), 'Restoring donor is late')
    clocks[DONOR] = {key: clock[key] for key in ('parsedDateTime', 'statsDateTime')}
    ready, remaining = validation_rows(groups, maps, baseline, sources, builds, clocks, profiles)
    queue, exclusions = rank({key: groups[key] for key in remaining}, complete_sources,
                              maps, builds, clocks, profiles, intervals, provider_root)
    require(set(ready) == set(final['validationWholeSeries']['after']['series'])
            and set(ready) - set(previous) == {RESTORED}, 'Validation whole-series cohort differs')
    tables = materialize(ready, maps)
    old, new = index([row for row in table['rows'] if row['window'] == 'validation']), index(tables['rows'])
    require(old.keys() <= new.keys() and tables['orders'] == table['featureOrder']
            and len(previous) == 20 and sum(map(len, previous.values())) == 47 and len(new) == 50,
            'Common validation table differs')
    changed = sorted(mid for mid in old if old[mid]['inputs'] != new[mid]['inputs'])
    return dict(format='h3-dreamleague29-validation-extension-v1', scope=table['scope'], replacesWindow='validation',
                previousCommon=table['windows']['validation']['common'], observedSeries=len(observed),
                observedMaps=sum(map(len, observed.values())), completeBracketSeries=len(groups),
                beforeClock=dict(maps=sum(map(len, previous.values())), wholeSeries=len(previous), queue=before_queue,
                                 exclusions=before_exclusions, restoredSeriesGap=gaps[RESTORED]),
                restoredSeries=dict(seriesKey=RESTORED, historyCutoffAtUs=str(cutoff), addedSourceId=DONOR,
                                    sourceClock=dict(receiptSha256=DONOR_CLOCK, **clock),
                                    targetMapIds=[row['matchId'] for row in ready[RESTORED]]),
                common=dict(maps=len(new), wholeSeries=len(ready)), newCommonMapIds=sorted(new.keys() - old.keys()),
                previousCommonInputsChanged=changed, queue=queue, queueExclusions=exclusions, clientProfiles=client_proofs,
                featureOrder=tables['orders'], rows=tables['rows'], strictEligibleMaps=0, providerRequests=1,
                trainingPerformed=False, independentTestPerformed=False, deployable=False,
                inputs={**{Path(path).name: sha for path, sha in (*BASELINE, VALIDATION, CLIENT, EWC, BUILD_6788, LATEST,
                                                                *OBSERVATIONS, PROFILE, TABLE, LAST, EVENTS)},
                        PINS.name: pins, BRACKET[0]: BRACKET[1], BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'client_root', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.client_root, args.clock_cache), indent=2, allow_nan=False))
