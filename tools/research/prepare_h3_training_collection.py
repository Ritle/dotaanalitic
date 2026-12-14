"""Verify an approved training-series selection before collecting its sources."""

import json
from pathlib import Path

from audit_h3_expansion import differences, exact_profiles, index, inspect_history
from collect_h3_replay_batch import COLLECTION_FORMAT, FROZEN_LOCATORS, verified_donor
from plan_h3_series_requests import EVENTS, request_set
from plan_h3_training_follow_up import (
    BIRMINGHAM_6726, BLAST_6697, REPORT, REPORT_AFTER_BIRMINGHAM, REPORT_AFTER_1078668, REPORT_AFTER_1065857,
    REPORT_AFTER_1065959,
    training_follow_up_context,
)
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_6725_follow_up import TRAINING_VERSIONS
from review_h3_birmingham_6726 import CLIENT as BIRMINGHAM_CLIENT, client_index
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague25_6332 import VERSION_CATALOGUE, stratz_version
from review_h3_dreamleague25_profiles import archive_time
from review_h3_dreamleague28_6709 import BUILD as BUILD_6709, PINS as FILES_6709, load_profile, provider_version_at
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require


QUEUE = (REPORT, 'c14f1ef076a07975490e82928f65c548c1b68308c8a0e31bcfaa613ad3210692')
QUEUE_AFTER_BIRMINGHAM = (REPORT_AFTER_BIRMINGHAM, '476038384383bdbe7bc38413bab6bd8bbe9d17bc677d374056624385fa967cd3')
QUEUE_AFTER_1078668 = (REPORT_AFTER_1078668, '596d7ed35a6f1ce8087094ab37a3e34b6cf88189a4e79b33e55c70c8ce524f92')
QUEUE_AFTER_1065857 = (REPORT_AFTER_1065857, 'd29a10bd38c45af9337ef6c3c8c38d925bca09987c0eca8058fe070aa28fbd79')
QUEUE_AFTER_1065959 = (REPORT_AFTER_1065959, '546c66136dffb5e4581e92e63b9b623609ca1fac9f93660ee184fa14b9099916')
PROFILE_GAPS = (Path('docs/evidence/s3-04-h3-training-profile-gaps-after-951274.json'),
                '50e2e2fc64a1023ec45be8a008522f3df8560e483b2cc371d202cf2bf904d155')
QUEUES_BY_AFTER = {'1078602': QUEUE_AFTER_BIRMINGHAM, '1078668': QUEUE_AFTER_1078668,
                   '951274': PROFILE_GAPS, '1065857': QUEUE_AFTER_1065857, '1065959': QUEUE_AFTER_1065959}
CHECKED_BLAST = (Path('docs/evidence/s3-04-h3-blast6-6697-1061873.json'),
                 'ef170ae6bea0e555e30b0f106fd0d90a442731bde69ad3f14dc09aedc8c3181a')
CHECKED_BIRMINGHAM = (Path('docs/evidence/s3-04-h3-birmingham-6726-1078602.json'),
                      '6a65029b8892cce3cfc112d46cccc1d32bbfff0b05e69ceaa84eb335cf79e19f')
CHECKED_1078668 = (Path('docs/evidence/s3-04-h3-birmingham-6726-1078668.json'),
                    '0afe3630deb8dd8ecd51a5b169b3c6613f9280ef9ded5a0882c5e214cc3273b4')
CHECKED_951274 = (Path('docs/evidence/s3-04-h3-dreamleague25-6327-951274.json'),
                  '248263d0d9099d79e2a783d3238598e4bf665f870dcd85d6d5c1c282ba698b86')
CHECKED_1065857 = (Path('docs/evidence/s3-04-h3-dreamleague28-6709-1065857.json'),
                  '2cae868b8bd33443738bda18ae056a60132210c86b2b5d0c1140e8e79c4ccedf')
CHECKED_1065959 = (Path('docs/evidence/s3-04-h3-dreamleague28-6709-1065959.json'),
                  'e580ce57b04b508e4a9643ce8ff4e64c0c534d6c02078b362e434a7dcede7d79')
CHECKED_1065903 = (Path('docs/evidence/s3-04-h3-dreamleague28-6709-1065903.json'),
                  'f1cb4dd9902cbd655ccf3cedef0a84dcfa58763bd0aedcd4119bc79c4ddd2acf')
DREAMLEAGUE_6327 = (Path('docs/evidence/s3-04-h3-dreamleague25-6327-profiles.json'),
                   'fab7b76af532ff83c3fea927fc09ed38a1b4ac732dedeeaae9cb4e29a57bdb52')
CHECKPOINTS = {
    '952663': (),
    '1061873': (CHECKED_BLAST,),
    '1078602': (CHECKED_BLAST, CHECKED_BIRMINGHAM),
    '1078668': (CHECKED_BLAST, CHECKED_BIRMINGHAM, CHECKED_1078668),
    '951274': (CHECKED_BLAST, CHECKED_BIRMINGHAM, CHECKED_1078668, CHECKED_951274),
    '1065857': (CHECKED_BLAST, CHECKED_BIRMINGHAM, CHECKED_1078668, CHECKED_951274, CHECKED_1065857),
    '1065959': (CHECKED_BLAST, CHECKED_BIRMINGHAM, CHECKED_1078668, CHECKED_951274, CHECKED_1065857, CHECKED_1065959),
    '1065903': (CHECKED_BLAST, CHECKED_BIRMINGHAM, CHECKED_1078668, CHECKED_951274,
                CHECKED_1065857, CHECKED_1065959, CHECKED_1065903),
}
APPROVED = {
    ('1061873', '952663'): ('19099', '6697', BLAST_6697),
    ('1078602', '1061873'): ('19422', '6726', BIRMINGHAM_6726),
    ('1078668', '1078602'): ('19422', '6726', BIRMINGHAM_6726),
    ('951274', '1078668'): ('17765', '6327', DREAMLEAGUE_6327),
    ('1065857', '951274'): ('19269', BUILD_6709, PROFILE_GAPS),
    ('1065959', '1065857'): ('19269', BUILD_6709, CHECKED_1065857),
    ('1065903', '1065959'): ('19269', BUILD_6709, CHECKED_1065857),
}


def collection_context(after):
    state, builds, clocks, profiles, audit, rows, baseline, _, pins = training_follow_up_context()
    checkpoints = CHECKPOINTS[after]
    for pin in checkpoints:
        previous = read_pinned(*pin)
        require(previous['sourcePinsSha256'] == state['sourcePinsSha256']
                and previous['trainingWholeSeries']['before'] == baseline
                and previous['strictEligibleMaps'] == audit['strictEligibleMaps'], 'Prior collection coverage differs')
        add_observations(previous, builds, clocks)
        baseline = previous['trainingWholeSeries']['after']
        if pin == CHECKED_1065857:
            client, profile = load_profile(state['sources'])
            require(previous['archiveProfile'] == {**client, 'heroes': len(profile),
                                                  'sourceFiles': {path.name: sha for path, sha in FILES_6709}}
                    and BUILD_6709 not in profiles, 'DreamLeague 28 profile differs')
            profiles[BUILD_6709] = profile
            pins = (*pins, *FILES_6709)
    if checkpoints:
        audit, rows = audit_rows(state['sources'], builds, clocks, verified_client_profiles=profiles)
        require(training_whole_series(state, rows) == baseline
                and audit['strictEligibleMaps'] == previous['strictEligibleMaps'], 'Training coverage changed')
    return state, builds, clocks, profiles, audit, rows, baseline, (*pins, *checkpoints)


def prepare_training(series_id, after):
    require((series_id, after) in APPROVED, 'Series is absent from the approved training request plan')
    league, build, client_pin = APPROVED[(series_id, after)]
    queue_pin = QUEUES_BY_AFTER.get(after, QUEUE)
    queue, client_report, catalogue = (read_pinned(*pin) for pin in (queue_pin, client_pin, EVENTS))
    state, builds, clocks, profiles, audit, rows, baseline, pins = collection_context(after)
    if queue_pin == PROFILE_GAPS:
        require(queue['firstBuild']['build'] == build and series_id in queue['firstBuild']['trialSeries'],
                'Series is absent from the chosen profile priority')
        gap, = [row for row in queue['series'] if row['seriesId'] == series_id]
        trial = {**gap, **gap['trial']}
    else:
        trial, = [trial for trial in queue['rankedSeries'] if trial['seriesId'] == series_id]
    require(queue['sourcePinsSha256'] == state['sourcePinsSha256']
            and queue['scope'] == 'exposed_development_only' and queue['window'] == 'train'
            and queue['trainingWholeSeries'] == {key: baseline[key] for key in ('maps', 'wholeSeries')}
            and queue['strictEligibleMaps'] == audit['strictEligibleMaps']
            and trial['providerLeagueId'] == league and trial['buildHypothesis'] == build,
            'Frozen collection plan differs')

    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    event, = [event for event in catalogue['events'] if event['providerLeagueId'] == league]
    key = json.dumps(['opendota', series_id], separators=(',', ':'))
    membership = state['membership'][key]
    targets = trial['targets']
    pending = trial['pending']
    require(membership['status'] == 'complete_map_list' and membership['valveSeriesId'] == series_id
            and membership['bestOf'] == trial['bestOf'] and len(membership['sourceMapIds']) == len(targets)
            and set(membership['sourceMapIds']) == set(targets)
            and bool(pending) and set(pending) == {mid for mid in targets if not rows[mid]['complete']}
            and all(rows[mid]['window'] == 'train' and rows[mid]['series'] == key
                    and builds.get(mid) == trial['observedTargetBuilds'][mid]
                    and builds.get(mid, build) == build for mid in targets),
            'Unexpected whole target series')
    first = min((maps[mid] for mid in targets), key=lambda row: int(row['startedAtUs']))
    known, candidates = trial['confirmedEarlyIds'], trial['candidateEarlyIds']
    donors = sorted(set(known) | set(candidates))

    if build == BUILD_6709:
        if queue_pin == PROFILE_GAPS:
            client, profile = load_profile(sources)
            # The discovery batch verifies its historical build hypotheses even before the public archive date.
            bounded_maps = targets
        else:
            client, profile = client_report['archiveProfile'], profiles[build]
            bounded_maps = [*targets, *donors]
        window = client['requestSearchWindow']
        lower, upper = archive_time(window['startAt']), archive_time(window['endAt'])
        require(client['build'] == build
                and all(lower <= int(maps[mid]['startedAtUs']) < upper for mid in bounded_maps),
                'Map is outside the archived profile search window')
        version = provider_version_at(int(first['startedAtUs']))
        pins = (*pins, VERSION_CATALOGUE, *FILES_6709)
    elif build == '6726':
        index_sha = client_index(read_pinned(*BIRMINGHAM_CLIENT), sources['birmSource']['indices']['6725'])
        lower, upper = client_report['requestWindowUs']
        version = client_report['historyStratzVersionId']
        require(client_report['build'] == build and index_sha == client_report['packageIndexSha256']
                and sources['matchingBirminghamIndices'][build] == index_sha
                and all(lower <= int(maps[mid]['startedAtUs']) < upper for mid in [*targets, *donors]),
                'Birmingham archived client or search interval differs')
        names = {hero['name']: hero['id'] for key, table in sources.items()
                 if key.startswith('cat-') for hero in table.values()}
        profile = exact_profiles(sources, names)[build]
        pins = (*pins, (Path(BIRMINGHAM_CLIENT[0]), BIRMINGHAM_CLIENT[1]))
    elif build == '6327':
        client = client_report['archiveProfiles'][build]
        window = client['requestSearchWindow']
        lower = archive_time(window['startAt'])
        upper = archive_time(window['endAt'])
        require(client['build'] == build
                and all(lower <= int(maps[mid]['startedAtUs']) < upper for mid in [*targets, *donors]),
                'DreamLeague archived client or search interval differs')
        profile = profiles[build]
        version = stratz_version()
        pins = (*pins, VERSION_CATALOGUE)
    else:
        client = client_report['client']
        lower = archive_time(max(client['steamTrackingCommitAt'], client['dotabuffCommitAt']))
        require(client['build'] == build, 'Different archived client')
        profile = profiles[build]
        version = TRAINING_VERSIONS[league][build]

    require(client_report['sourcePinsSha256'] == state['sourcePinsSha256']
            and first['startedAtUs'] == trial['earliestTargetAtUs']
            and all(meta[mid]['leagueId'] == event['leagueId'] and maps[mid]['isPro'] is True
                    for mid in [*targets, *donors])
            and (build == BUILD_6709 or all(lower <= int(maps[mid]['startedAtUs']) for mid in [*targets, *donors]))
            and all(verified_donor(state['membership'], maps[mid], series_id) for mid in donors)
            and all(builds.get(mid) == build for mid in known)
            and all(builds.get(mid, build) == build and mid not in clocks for mid in candidates),
            'Unexpected history source or archive date')
    timely, possible = inspect_history(first, [maps[mid] for mid in donors], clocks)
    require({row['matchId'] for row in timely} == set(known)
            and {row['matchId'] for row in possible} == set(donors), 'History differs at the first map start')
    for mid in pending:
        target = maps[mid]
        sides = [[player['heroId'] for player in target['players'] if (player['slot'] >= 128) == dire]
                 for dire in (False, True)]
        require(coverage(possible, target)['covered'] and differences(profile, sides) is not None,
                'Frozen history cannot cover a target draft')

    headers, possible_clocks = trial['headerIds'], trial['possibleClockIds']
    require(request_set(pending, donors, builds, clocks)
            == {('header', mid) for mid in headers} | {('clock', mid) for mid in possible_clocks},
            'Frozen request budget differs')
    locators = {mid: maps[mid]['receiptSha256'] for mid in headers}
    for mid, fingerprint in locators.items():
        payload = read_pinned(FROZEN_LOCATORS / f'opendota-{mid}.json', fingerprint)
        verify_locator(maps[mid], payload, league=league)
    group = dict(targets=targets, pending=pending, historyToVerify=dict.fromkeys(pending, candidates),
                 verifiedHistory=dict.fromkeys(pending, known))
    plan = dict(format=COLLECTION_FORMAT, inputs={Path(path).as_posix(): checksum
                                                 for path, checksum in (*pins, queue_pin, client_pin, EVENTS)},
                sourcePinsSha256=state['sourcePinsSha256'], window='train', leagueId=league,
                seriesId=series_id, build=build, providerGameVersionId=version,
                group=group, donors=donors, headerIds=headers, possibleClockIds=possible_clocks,
                frozenLocators=locators)
    if len(targets) > 1:
        plan['historyCutoffAtUs'] = first['startedAtUs']
    return plan, maps, builds, clocks, profile
