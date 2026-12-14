"""Verify exact client resources for the DreamLeague 28 development cohort."""

import argparse
from dataclasses import dataclass
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_receipt_recovery import describe_batches, recovery_rows
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_6725_follow_up import PACKETS, training_context, training_events
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_dreamleague_two_series import changed_coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6715'
LEAGUE = '19269'
SERIES = {'1068145', '1068197'}
CACHE = Path('.tools/h3-dreamleague28-6715')
OUTPUT = Path('docs/evidence/s3-04-h3-dreamleague28-6715.json')
HEADERS = (PACKETS['dreamleague28-first'].output, '4d64f731205152a9be979f3506221a79eb61943a1a4d232a65779916005dc1af')
TRACKER = 'cec7c3cf7527fd882da2309fd329f460d0ef1dad'
DOTABUFF = '01aa115c508bb633637d1f28ce8d7086ae0cbcbc'
FILES = {
    'tracker-commits.json': '627f53270e75fd0169c058e4aef47b7d7ddad3a989aac0b593d770e81985b0dc',
    'dotabuff-commits.json': '4c8fbf26a90496d7e062dd0ff27b589bab8272aaa518e2f50736c3780f0da1ba',
    'steam.inf': 'ddb04f66c0ec3aef698d7e2c8cc5306814e094c0d7ec401b805542df57f11d2c',
    'pak01_dir.txt': '6051b21402aab1bd418dba52c709a85d95df5f713ad7561c961fc28bba3f3c80',
    'npc_heroes.txt': '2cdaa0a34b39d05be14b0dd1c2f4a84cce6e56185f2045d33b77a14b07bfdd53',
}
PROFILE_6715 = (OUTPUT, '01aa8581075c2ba18566a27ed42ef3ac8bb819d18d88f7cc3403cab3dc4abce6')
PROFILE_6717_FILES = {
    'tracker-commits.json': '06dc6c084faccc717b36b4ece81636bf7ce49a00f870e7dbbdf753d521ee2103',
    'dotabuff-commits.json': '26cf15def192ed11f4e17f652e6eb207b5925a08208c19b14286291980ea79c2',
    'steam.inf': 'baa32f83184292586c80ebb13c5cde06293b3276e1c53c0303826f9b3a8ac9ef',
    'pak01_dir.txt': 'e463436bdd6f5d9bccbcb39012d8f45ba26f8c58f5257db6390975dbf143a1f5',
    'npc_heroes.txt': '2cdaa0a34b39d05be14b0dd1c2f4a84cce6e56185f2045d33b77a14b07bfdd53',
}


@dataclass(frozen=True)
class ProfilePacket:
    build: str
    series: set[str]
    target_count: int
    cache: Path
    output: Path
    tracker: str
    dotabuff: str
    files: dict[str, str]
    prior_reports: tuple[tuple[Path, str], ...] = ()


PROFILES = {
    BUILD: ProfilePacket(BUILD, SERIES, 5, CACHE, OUTPUT, TRACKER, DOTABUFF, FILES),
    '6717': ProfilePacket(
        '6717', {'1069489'}, 3, Path('.tools/h3-dreamleague28-6717'),
        Path('docs/evidence/s3-04-h3-dreamleague28-6717.json'),
        '373c33bbb66ee60946c291f5470eacc85d567400', 'd7caf661aa256068c400c2d4f5225f59e52f74f4', PROFILE_6717_FILES,
        (
            (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1068145.json'),
             '4dbd8b3143c35eee29a48d720f09ed827fd5f733b66e5eae79b9dba7c9474615'),
            (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1068145-second.json'),
             '000bf29e95dd229d3a62caeecce8893bd8f1758ae205e234fec9e8fb5bfe7bf9'),
            (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1069489.json'),
             '436fd16be30bd77af130b207cb1846502dfb520aa62e71e34d9b4891c664cfb0'),
        )),
}


def header_context():
    state, builds, clocks, profiles, _ = training_context()
    previous = read_pinned(*HEADERS)
    require(previous['sourcePinsSha256'] == state['sourcePinsSha256'], 'Training corpus changed')
    packet = PACKETS['dreamleague28-first']
    for path, digest in (*packet.older, packet.plan):
        require(previous['inputs'].get(path.as_posix()) == digest, 'Training observation chain changed')
        report = read_pinned(path, digest)
        require(report['sourcePinsSha256'] == state['sourcePinsSha256'], 'Previous corpus changed')
        add_observations(report, builds, clocks)
    add_observations(previous, builds, clocks)
    return state, builds, clocks, profiles, previous


def load_profile(sources, packet=PROFILES[BUILD]):
    return read_archived_profile(sources, build=packet.build, cache=packet.cache, hashes=packet.files,
                                 tracker_revision=packet.tracker, dotabuff_revision=packet.dotabuff)


def review(root, packet=PROFILES[BUILD]):
    state, builds, clocks, profiles, previous = header_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    baseline_pin = HEADERS
    if packet.prior_reports:
        baseline_pin = packet.prior_reports[-1]
        previous = read_pinned(*baseline_pin)
        require(previous['sourcePinsSha256'] == state['sourcePinsSha256']
                and previous['inputs'].get(PROFILE_6715[0].as_posix()) == PROFILE_6715[1]
                and BUILD not in profiles, 'Earlier profile or training corpus changed')
        client_6715, profiles[BUILD] = load_profile(sources)
        require(client_6715 == read_pinned(*PROFILE_6715)['client'], 'Earlier client profile changed')
        for path, digest in packet.prior_reports[:-1]:
            require(previous['inputs'].get(path.as_posix()) == digest, 'Earlier history chain changed')
            earlier = read_pinned(path, digest)
            require(earlier['sourcePinsSha256'] == state['sourcePinsSha256'], 'Earlier training corpus changed')
            add_observations(earlier, builds, clocks)
        add_observations(previous, builds, clocks)
    before_audit, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    baseline = training_whole_series(state, before)
    require(baseline == previous['trainingWholeSeries']['after'] and
            {w: r['complete'] for w, r in before_audit['windows'].items()}
            == {w: r['after'] for w, r in previous['windows'].items()}, 'Coverage baseline differs')

    require(packet.build not in profiles, 'Build profile already present')
    client, profiles[packet.build] = load_profile(sources, packet)
    latest_commit_at = max(datetime.fromisoformat(client[k]).timestamp()
                           for k in ('steamTrackingCommitAt', 'dotabuffCommitAt')) * 10**6
    after_audit, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    groups = []
    for group in previous['targetSeries']:
        sid = group['valveMembership']['valveSeriesId']
        if sid not in packet.series:
            continue
        key = group['seriesKey']
        membership = state['membership'][key]
        require(group['leagueId'] == LEAGUE and group['window'] == 'train'
                and membership == group['valveMembership'], 'Target series changed')
        targets = []
        for mid in membership['sourceMapIds']:
            row = after[mid]
            cutoff = int(maps[mid]['startedAtUs'])
            require(row['series'] == key and row['window'] == 'train' and row['build'] == packet.build
                    and latest_commit_at < cutoff and before[mid]['client'] is None and row['client'] is not None,
                    'Client profile missing, late or incompatible with target')
            targets.append(dict(matchId=mid, cutoffAtUs=str(cutoff), clientTeamADelta=row['client'],
                                historyIds=row['timely'], complete=row['complete']))
        groups.append(dict(valveMembership=membership, targets=targets,
                           complete=all(row['complete'] for row in targets)))
    require({g['valveMembership']['valveSeriesId'] for g in groups} == packet.series
            and sum(len(g['targets']) for g in groups) == packet.target_count, 'Unexpected DreamLeague 28 cohort')

    gained = changed_coverage(before, after)
    require(all(after[mid]['window'] == 'train' and after[mid]['build'] == packet.build for mid in gained),
            'Unexpected coverage gain')
    events = training_events(state, after, builds, clocks, profiles)
    next_event, = [e for e in events if e['providerLeagueId'] == LEAGUE]
    return dict(format=f'h3-dreamleague28-{packet.build}-profile-v1', scope='exposed_development_only',
                inputs={**previous['inputs'], baseline_pin[0].as_posix(): baseline_pin[1]},
                sourcePinsSha256=state['sourcePinsSha256'], client=client, sourceFiles=packet.files,
                targetSeries=groups, newlyCoveredMaps=gained,
                trainingWholeSeries=dict(before=baseline, after=training_whole_series(state, after)),
                windows={w: dict(before=r['complete'], after=after_audit['windows'][w]['complete'])
                         for w, r in before_audit['windows'].items()},
                strictEligibleMaps=after_audit['strictEligibleMaps'],
                nextDreamLeague28Plan=next_event,
                trainingBatches=describe_batches(events, recovery_rows(events, maps, [], root)),
                replayRequests=0, stratzRequests=0, scored=False, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--build', choices=PROFILES, default=BUILD)
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    packet = PROFILES[args.build]
    result = review(args.archive_root, packet)
    if args.mode == 'write':
        save(packet.output, result)
    else:
        require(result == json.loads(packet.output.read_bytes()), 'Published client profile report differs')
    print(json.dumps(result['trainingWholeSeries']))
