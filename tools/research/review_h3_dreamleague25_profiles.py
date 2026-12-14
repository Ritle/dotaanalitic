"""Reproduce the archived build profiles and DreamLeague 25 development queue."""
import argparse
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import describe_batches, recovery_rows
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_6725_follow_up import PACKETS, training_context, training_events
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague28_6715 import PROFILES, load_profile
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import read_pinned, require, save


PACKET = PACKETS['dreamleague25-6312-tenth']
LATEST = (PACKET.output, '16f6cb5e93c92ae99d3da366cab38038d9906f40a1f4d1bfa6ef41b41fc419af')
OUTPUT = Path('docs/evidence/s3-04-h3-dreamleague25-6327-profiles.json')
DISCOVERY = Path('.tools/h3-dreamleague25-build-discovery')
LOCATORS = DISCOVERY / 'verified-locators.json'
SOURCE_LOGS = Path('.tools/h3-dreamleague25-6324-sources')
LOG_HASHES = {
    'tracker-commits.json': 'db68c0e9d2fc3e22971f6ef744a694930448b1fa267188a2c738cd99f4628772',
    'dotabuff-commits.json': '4cd39614207db2640e5c41ab888f411a732f15d5ac2042d3cc2e75caa445fb0d',
}
ARCHIVES = {
    '6324': {
        'tracker': '496d563013815d825c23235acbc94f2c4cde6879',
        'dotabuff': 'a11d97da7c908c42ace2ec897f5d555168ccfd01',
        'nextArchiveAt': '2025-02-19T20:20:31Z',
        'files': {
            'steam.inf': 'ab8e5be7a5e976924aa74a150180c6b7d92d555df9182f7698e5add52f7583fb',
            'pak01_dir.txt': '7f8ec830f93aeeb231ef3db1e9b983b75a363640ba20a6cd1005258fc3aac226',
            'npc_heroes.txt': '87d6bacc4a0ab09f94da1427c929d2183ebf20c7a4d8104c4937bccb4e95d0da',
        },
    },
    '6327': {
        'tracker': 'e1339d0d8a23a97dd8a19e32cca1f99a1246214b',
        'dotabuff': 'b93cb0ee05ab249290c2f6fff0003d1c2a990cdc',
        'nextArchiveAt': '2025-02-20T22:40:17Z',
        'files': {
            'steam.inf': 'bc8939a7c813d5b60bb965a16abec7acc99bae1e8ff0b0a663b34639d4c521fd',
            'pak01_dir.txt': '4b2f9d0c140a4c2c10700f34c1e6f85d1dfbd4170e16fd83025b4987916afbb7',
            'npc_heroes.txt': '87d6bacc4a0ab09f94da1427c929d2183ebf20c7a4d8104c4937bccb4e95d0da',
        },
    },
}


def archive_time(value):
    return int(datetime.fromisoformat(value).timestamp()) * 1_000_000


def profile_context():
    state, builds, clocks, profiles, _ = training_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    baseline = read_pinned(*LATEST)
    pins = (*PACKET.older, PACKET.plan)
    for path, digest in (*pins, LATEST):
        require((path, digest) == LATEST or baseline['inputs'].get(path.as_posix()) == digest,
                'Training observation chain changed')
        report = read_pinned(path, digest)
        require(report['sourcePinsSha256'] == state['sourcePinsSha256'], 'Training corpus changed')
        add_observations(report, builds, clocks)
    for build, path, digest in PACKET.extra_profiles:
        require(baseline['inputs'].get(path.as_posix()) == digest, 'Training profile chain changed')
        client, profiles[build] = load_profile(sources, PROFILES[build])
        require(client == read_pinned(path, digest)['client'], 'Previously verified client profile changed')
    earlier = PACKET.discovered_client
    metadata, profiles[earlier.build] = read_archived_profile(
        sources, build=earlier.build, cache=earlier.cache, hashes=earlier.files,
        tracker_revision=earlier.tracker_revision, dotabuff_revision=earlier.dotabuff_revision)
    require(metadata == baseline['client'] and earlier.files == baseline['clientSourceFiles'],
            'Previously verified DreamLeague client profile changed')
    before_audit, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    require(training_whole_series(state, before) == baseline['trainingWholeSeries']['after'],
            'Training coverage baseline changed')

    intervals = dict(sources.get('requestBuildIntervals', {}))
    archive_evidence = {}
    for build, source in ARCHIVES.items():
        cache = Path(f'.tools/h3-dreamleague25-{build}-sources')
        client, profiles[build] = read_archived_profile(
            sources, build=build, cache=cache, hashes={**LOG_HASHES, **source['files']},
            tracker_revision=source['tracker'], dotabuff_revision=source['dotabuff'],
            logs_cache=SOURCE_LOGS)
        start = max(client[key] for key in ('steamTrackingCommitAt', 'dotabuffCommitAt'))
        end = source['nextArchiveAt']
        intervals[build] = (archive_time(start), archive_time(end))
        anchors = sorted(mid for mid, recorded in builds.items() if recorded == build)
        require(anchors and all(intervals[build][0] <= int(maps[mid]['startedAtUs']) < intervals[build][1]
                                for mid in anchors), 'Archive window does not cover confirmed replays')
        archive_evidence[build] = {
            **client,
            'heroes': len(profiles[build]),
            'confirmedReplayIds': anchors,
            'requestSearchWindow': {'startAt': start, 'endAt': end},
            'sourceFiles': {**{(SOURCE_LOGS / name).as_posix(): digest for name, digest in LOG_HASHES.items()},
                            **{(cache / name).as_posix(): digest for name, digest in source['files'].items()}},
        }

    # Archive timestamps bound the search only. Coverage still needs replay and clock evidence.
    ranked_sources = {**sources, 'requestBuildIntervals': intervals}
    ranked_state = {**state, 'sources': ranked_sources}
    return ranked_state, builds, clocks, profiles, archive_evidence, baseline, before_audit, before


def review(root):
    ranked_state, builds, clocks, profiles, archive_evidence, baseline, before_audit, before = profile_context()
    sources = ranked_state['sources']
    after_audit, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    events = training_events(ranked_state, after, builds, clocks, profiles)
    recovery = recovery_rows(events, index(sources['history']['maps']), [], root)
    return {
        'format': 'h3-dreamleague25-archived-client-review-v1',
        'baseline': {'path': LATEST[0].as_posix(), 'sha256': LATEST[1]},
        'sourcePinsSha256': ranked_state['sourcePinsSha256'],
        'archiveProfiles': archive_evidence,
        'before': baseline['nextDreamLeague25Plan'],
        'after': next(event for event in events if event['providerLeagueId'] == '17765'),
        'trainingBatches': describe_batches(events, recovery),
        'trainingWholeSeries': {
            'before': training_whole_series(ranked_state, before),
            'after': training_whole_series(ranked_state, after),
        },
        'newlyCoveredMaps': sorted(mid for mid, row in after.items() if row['complete'] and not before[mid]['complete']),
        'strictEligibleMaps': {'before': before_audit['strictEligibleMaps'], 'after': after_audit['strictEligibleMaps']},
    }


def review_locators(result):
    state, *_ = training_context()
    maps = index(state['sources']['history']['maps'])
    batch = next(batch for batch in result['trainingBatches'] if batch['leagueId'] == '17765')
    league = batch['leagueId']
    valve = read_pinned(*BRACKETS)[league]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == league, 'Unexpected Valve archive')
    ranked, = [group for group in result['after']['batches']
               if group['buildHypothesis'] == batch['buildHypothesis']]
    plans = ranked['batch']
    require([plan['series'] for plan in plans] == batch['series'], 'Training request plan changed')
    targets = {mid: state['membership'][plan['series']] for plan in plans
               for mid in plan['targets']}
    require(all(maps[mid]['seriesId'] != maps[donor]['seriesId']
                for plan in plans for mid, donor in plan['historyToVerify'].items()),
            'Historical source appears in its target series')

    locators = {}
    for mid in batch['headerIds']:
        match = maps[mid]
        sid = match['seriesId']
        path = DISCOVERY / f'opendota-{mid}.json'
        raw = path.read_bytes()
        verify_locator(match, json.loads(raw), league=league)
        members = {row['matchId'] for row in maps.values() if row['seriesId'] == sid}
        membership = source_membership(archive, members, sid, check_score=True)
        require(membership['status'] == 'complete_map_list' and membership == targets.get(mid, membership),
                f'Unverified Valve membership for {mid}')
        locators[mid] = {'path': path.as_posix(), 'sha256': sha256(raw).hexdigest(),
                         'corpusSha256': match['receiptSha256'], 'valveMembership': membership}
    return {'format': 'h3-dreamleague25-verified-locators-v1', 'valveArchiveSha256': valve['sha256'],
            'locators': locators}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    parser.add_argument('--with-locators', action='store_true')
    args = parser.parse_args()
    result = review(args.archive_root)
    if args.mode == 'write':
        save(OUTPUT, result)
    else:
        require(result == json.loads(OUTPUT.read_bytes()), 'Published archive review differs')
    if args.with_locators:
        locators = review_locators(result)
        if args.mode == 'write':
            save(LOCATORS, locators)
        else:
            require(locators == json.loads(LOCATORS.read_bytes()), 'Published locator review differs')
    print(json.dumps({key: result[key] for key in ('trainingBatches', 'newlyCoveredMaps')}))
