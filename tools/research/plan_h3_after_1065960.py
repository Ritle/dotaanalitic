"""Reconcile the remaining whole H3 training series against archived evidence."""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path

from audit_h3_expansion import differences, exact_profiles, index, inspect_history, merge_verified_profiles
from collect_h3_replay_batch import verified_donor
from freeze_h3_1065960_training_revision import PROOF, SERIES_KEY, frozen_training
from plan_h3_training_follow_up import LAST, profile_search_intervals, rank
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague25_profiles import archive_time
from review_h3_dreamleague_1065960_cross_event import BUILD, CAMPAIGN, CHECKPOINT, DREAMLEAGUE_DONOR, ROOT
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import coverage
from review_h3_late_pilot_builds import read_pinned, require
from run_h3_training_campaign import campaign_predecessors, load_campaign, load_profile


REVISION = (
    ROOT / 'docs/evidence/s3-04-h3-dreamleague28-1065960-training-revision.json',
    '76258dd9c26cda68e48a29f126144c252bf4484b1dd630d733ac9f88799b3921',
)
BIRMINGHAM = (
    ROOT / 'docs/evidence/s3-04-h3-birmingham-6733-1078975.json',
    '65080154b0e843e1634927f28f9045843dbff58c0b85dd2cac40aa309962a684',
)
SOURCE_AUDIT = (
    ROOT / 'docs/evidence/s3-04-h3-dreamleague28-6709-cross-event-history.json',
    'c63879fb144afecece08f7ff11c388a1fdde6761c568318362da2cfcbcb01ef9',
)


def exact_archive(state, rows, builds, clocks, profiles):
    maps = index(state['sources']['history']['maps'])
    meta = index(state['sources']['meta'])
    membership = state['membership']
    donors = {
        build: [row for row in historical_pool(maps, builds, build=build)
                if builds.get(row['matchId']) == build and row['matchId'] in clocks
                and verified_donor(membership, row, None)]
        for build in profiles
    }
    groups = defaultdict(list)
    for row in state['targets']:
        if row['window'] == 'train':
            groups[row['series']].append(row['id'])
    counts = Counter()
    covered, closest = [], []
    for key, ids in sorted(groups.items()):
        series = membership[key]
        if series['status'] != 'complete_map_list' or set(series['sourceMapIds']) != set(ids):
            counts['unverifiedWholeSeries'] += 1
            continue
        if all(rows[mid]['complete'] for mid in ids):
            counts['alreadyCovered'] += 1
            continue
        common = {builds.get(mid) for mid in ids}
        if None in common or len(common) != 1:
            counts['noConfirmedCommonBuild'] += 1
            continue
        build, = common
        ids.sort(key=lambda mid: (int(maps[mid]['startedAtUs']), mid))
        targets = [maps[mid] for mid in ids]
        drafts = [
            [[p['heroId'] for p in target['players'] if (p['slot'] >= 128) == dire] for dire in (False, True)]
            for target in targets
        ]
        if any(not rows[mid]['tags'] or differences(profiles.get(build, {}), draft) is None
               for mid, draft in zip(ids, drafts, strict=True)):
            counts['missingHeroProfile'] += 1
            continue
        league = meta[ids[0]]['leagueId']
        require(all(meta[mid]['leagueId'] == league for mid in ids), 'Target series spans multiple leagues')
        # Freeze the donor set at the first map for the entire target series.
        eligible, _ = inspect_history(targets[0], donors[build], clocks)
        local = [row for row in eligible if meta[row['matchId']]['leagueId'] == league]
        local_coverage = [coverage(local, target) for target in targets]
        all_coverage = [coverage(eligible, target) for target in targets]
        row = dict(seriesId=series['valveSeriesId'], targetIds=ids, build=build,
                   cutoffAtUs=targets[0]['startedAtUs'], sameLeague=local_coverage, allVerifiedLeagues=all_coverage)
        if all(info['covered'] for info in local_coverage):
            counts['coveredFromSameLeague'] += 1
            covered.append(row)
        elif all(info['covered'] for info in all_coverage):
            counts['coveredFromMultipleLeagues'] += 1
            covered.append(row)
        else:
            counts['missingTimelyHistory'] += 1
            if any(info['covered'] for info in all_coverage):
                closest.append(row)
    require(len(groups) == sum(counts.values()), 'Archive survey denominator differs')
    return dict(observedSeries=len(groups), counts=dict(sorted(counts.items())), covered=covered, partlyCovered=closest)


def load_revision_context():
    revision = read_pinned(*REVISION)
    proof = read_pinned(*PROOF)
    checkpoint = read_pinned(*CHECKPOINT)
    related = read_pinned(*SOURCE_AUDIT)
    birmingham = read_pinned(*BIRMINGHAM)
    context = load_campaign(CAMPAIGN)
    state, sources, maps = (context[key] for key in ('state', 'sources', 'maps'))
    require(revision['strictEligibleMaps'] == 0
            and revision['sourcePinsSha256'] == checkpoint['sourcePinsSha256'] == state['sourcePinsSha256']
            == birmingham['sourcePinsSha256'], 'Different frozen development corpus')
    rows, parent = frozen_training(state, context, checkpoint)
    additions = proof['results']
    require(all(row['crossEventWithNewDonor']['covered'] for row in additions.values())
            and set(additions) == {row['matchId'] for row in revision['additions']}, 'Different accepted revision')
    rows.update({mid: {**rows[mid], 'complete': True} for mid in additions})
    baseline = training_whole_series(state, rows)
    require(set(baseline['series']) == set(revision['series']) == set(parent['series']) | {SERIES_KEY}
            and all(state['membership'][key]['sourceMapIds'] == revision['series'][key] for key in baseline['series'])
            and {key: baseline[key] for key in ('maps', 'wholeSeries')} == revision['after'],
            'Local training revision differs')
    builds, clocks = context['builds'].copy(), context['clocks'].copy()
    record, = checkpoint['rounds']
    add_observations(record, builds, clocks)
    donor = related['series']['1065960']['additionalDreamLeagueEvidence']
    require(donor['sourceMembership'] == state['membership']['["opendota","1065832"]']
            and DREAMLEAGUE_DONOR in donor['sourceMembership']['sourceMapIds'], 'Different DreamLeague donor')
    add_observations({
        'headers': {**{mid: {'serverBuild': BUILD} for mid in (*additions, DREAMLEAGUE_DONOR)},
                    birmingham['header']['matchId']: birmingham['header']},
        'historicalClocks': {DREAMLEAGUE_DONOR: donor},
    }, builds, clocks)
    archive_profile, profile, bounds = load_profile({'build': '6733', 'archive': birmingham['archive']}, sources)
    require(archive_profile == birmingham['client'], 'Different Birmingham archive profile')
    names = {hero['name']: hero['id'] for key, catalogue in sources.items() if key.startswith('cat-')
             for hero in catalogue.values()}
    profiles = merge_verified_profiles(exact_profiles(sources, names), context['profiles'])
    profiles = merge_verified_profiles(profiles, {'6733': profile})
    intervals = profile_search_intervals(sources, read_pinned(*LAST))
    predecessor = {'name': CAMPAIGN, 'reportSha256': CHECKPOINT[1]}
    successor = {'name': 'h3-after-1065960', 'afterSeriesId': context['policy']['afterSeriesId'],
                 'previousCampaign': predecessor}
    for policy, terminal in campaign_predecessors(successor):
        window = terminal['archiveProfile']['requestSearchWindow']
        intervals[policy['build']] = tuple(archive_time(window[key]) for key in ('startAt', 'endAt'))
    intervals['6733'] = bounds
    return context, revision, rows, builds, clocks, profiles, intervals


def audit_queue(archive_root, context, rows, builds, clocks, profiles, intervals, training_series):
    state, sources = context['state'], context['sources']
    confirmed = exact_archive(state, rows, builds, clocks, profiles)
    profile_gaps = []
    total, excluded, trial = rank(state, rows, builds, clocks, profiles, intervals, context['events'], archive_root,
                                  profile_gaps=profile_gaps)
    # Confirm a proposed refresh with the existing same-event restrictions.
    scoped = []
    meta = index(sources['meta'])
    for candidate in trial:
        key = json.dumps(['opendota', candidate['seriesId']], separators=(',', ':'))
        subset = {**state, 'targets': [row for row in state['targets'] if row['series'] == key]}
        _, _, same_event = rank(subset, rows, builds, clocks, profiles, intervals, context['events'], archive_root,
                                league_scope=meta[candidate['targets'][0]]['leagueId'])
        scoped.extend(same_event)
    require(total == confirmed['observedSeries'] and confirmed['counts']['alreadyCovered'] == training_series,
            'Archive and request plans cover different training targets')
    return dict(exact=confirmed, queueExclusions=excluded, hypothesesToCheck=trial, sameEventTrials=scoped,
                missingProfileTrials=[item for item in profile_gaps if item['trial']])


def build(archive_root):
    context, revision, rows, builds, clocks, profiles, intervals = load_revision_context()
    queue = audit_queue(archive_root, context, rows, builds, clocks, profiles, intervals, revision['after']['wholeSeries'])
    return dict(format='h3-after-1065960-archive-plan-v1', scope='exposed_development_only', window='train',
                inputs={path.name: sha for path, sha in (REVISION, PROOF, CHECKPOINT, BIRMINGHAM, SOURCE_AUDIT)},
                sourcePinsSha256=revision['sourcePinsSha256'], trainingWholeSeries=revision['after'], **queue, providerRequests=0,
                strictEligibleMaps=0, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root), indent=2, allow_nan=False))
