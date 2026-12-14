"""Reproduce the DreamLeague 28 checks that build on verified client profiles."""

import argparse
from dataclasses import dataclass
from datetime import datetime
from itertools import combinations
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_receipt_recovery import describe_batches, recovery_rows
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_6725_follow_up import BRACKETS, training_events
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague28_6715 import BUILD, LEAGUE, PROFILES, PROFILE_6715, header_context, load_profile
from review_h3_dreamleague_6791 import historical_pool
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts, required_clocks
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import review_batches, source_membership
from review_h3_late_pilot_builds import read_pinned, require, save


PROFILE = PROFILE_6715
PROFILE_6717 = (PROFILES['6717'].output, 'b9dd26f463537a14bc3873b0575aefd1bbeb1100915155e487b81fc3eabf35ee')
STRATZ_CATALOG = (Path('docs/evidence/s3-04-h3-stratz-pilot-patches.json'),
                  '0ef6ab346b34a796a5c2291466b5a8b70703690a86bf694f4ad152f275ee6321')
SERIES = '1068145'
FIRST_REPORT = (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1068145.json'),
                '4dbd8b3143c35eee29a48d720f09ed827fd5f733b66e5eae79b9dba7c9474615')
SECOND_REPORT = (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1068145-second.json'),
                 '000bf29e95dd229d3a62caeecce8893bd8f1758ae205e234fec9e8fb5bfe7bf9')
REPORT_1069489 = (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1069489.json'),
                  '436fd16be30bd77af130b207cb1846502dfb520aa62e71e34d9b4891c664cfb0')
REPORT_1069583 = (Path('docs/evidence/s3-04-h3-dreamleague28-6717-1069583.json'),
                  'a0c9c4c717af68b25ca7f6f72360a323e1b3e125aae378622ddd41e3cab562c1')


@dataclass(frozen=True)
class Packet:
    base: tuple[Path, str]
    donors: dict[str, str | list[str]]
    locators: dict[str, str]
    cache: Path
    output: Path
    format: str
    series: str = SERIES
    earlier: tuple[tuple[Path, str], ...] = ()
    profile: tuple[Path, str] = PROFILE
    build: str = BUILD
    inspect_combined_history: bool = False


PACKETS = {
    'first': Packet(
        PROFILE, {'8704911047': '8704672982', '8704994010': '8704372110'},
        {
            '8704372110': '35666829198b19cd079b04447e1dff5a7c09d9ed3bd7e878f6043441b85133a1',
            '8704672982': '7a3c2bda0c7310fe040a2a43ebfb2b323f4e8c5a10124a21e45db72bdc54a1b7',
        },
        Path('.tools/h3-dreamleague28-6715-1068145'), FIRST_REPORT[0], 'h3-dreamleague28-6715-1068145-v1'),
    'second': Packet(
        FIRST_REPORT, {'8704911047': '8703862527'},
        {'8703862527': 'c958ced37cf15d5200ffacfcad427746fc2eb21996a535d19c315f6b5e638080'},
        Path('.tools/h3-dreamleague28-6715-1068145-next'),
        SECOND_REPORT[0], 'h3-dreamleague28-6715-1068145-second-v1'),
    '1069489': Packet(
        SECOND_REPORT, {'8710135523': '8705093983', '8710260672': '8705093983'},
        {
            '8710019404': 'd42607cf8dcb7c9cb5c932f6e60a3e390d413f40f09eadf91c91ceb5f7de3b2c',
            '8710135523': '51325f336638de94609814e84a7231c897a4f348ebd7f61487315ca49c38c445',
            '8710260672': 'ad0bb057d72594c796ddf8f83b6e0bb726f0bd50b135da75a30c5b23fd313a22',
        },
        Path('.tools/h3-dreamleague28-6715-1069489'), REPORT_1069489[0],
        'h3-dreamleague28-6715-1069489-v1', series='1069489', earlier=(FIRST_REPORT,)),
    '1069583': Packet(
        PROFILE_6717, {'8710371476': '8707662784', '8710481024': '8708293887'},
        {
            '8707662784': '6694363375ab6948570b1a9c355e83caf0d6cafc4d9ff7009ac98c8205718830',
            '8708293887': '5a425a390eace98e323c69106975516f06a4eee59c41d3f77e60e0f54b07b4ea',
            '8710371476': '2eff83263f8fd19ee5867ae3ac85067164e3565a5873da9501008017a75d3998',
            '8710481024': 'dbba3e4dae8a10f770ccc876d7328a09a4ed08dcaa8bee5ef11b700afeca8fd7',
        },
        Path('.tools/h3-dreamleague28-6717-1069583'), REPORT_1069583[0],
        'h3-dreamleague28-6717-1069583-v1', series='1069583', earlier=(FIRST_REPORT, SECOND_REPORT, REPORT_1069489),
        profile=PROFILE_6717, build='6717', inspect_combined_history=True),
    '1069583-second': Packet(
        REPORT_1069583, {'8710371476': ['8708347585', '8710019404']},
        {'8708347585': 'e42dd9aae4753684780b025826d1a045716212953b6ff94a35b70bba8db5bf56'},
        Path('.tools/h3-dreamleague28-6717-1069583-next'),
        Path('docs/evidence/s3-04-h3-dreamleague28-6717-1069583-second.json'),
        'h3-dreamleague28-6717-1069583-second-v1', series='1069583',
        earlier=(FIRST_REPORT, SECOND_REPORT, REPORT_1069489),
        profile=PROFILE_6717, build='6717', inspect_combined_history=True),
}


def combined_history(target, pool, builds, clocks, build):
    timely, possible = inspect_history(target, pool, clocks)
    verified = [m for m in timely if builds.get(m['matchId']) == build]
    verified_ids = {m['matchId'] for m in verified}
    candidates = [m for m in possible if m['matchId'] not in verified_ids]
    for size in (1, 2):
        options = [sorted(m['matchId'] for m in group) for group in combinations(candidates, size)
                   if coverage([*verified, *group], target)['covered']]
        if options:
            return dict(verifiedHistoryIds=sorted(verified_ids), minimumAdditionalMaps=size,
                        options=sorted(options, key=lambda ids: (sum(mid not in builds for mid in ids), ids)))
    return dict(verifiedHistoryIds=sorted(verified_ids), minimumAdditionalMaps=None, options=[])


def review(root, packet=PACKETS['first'], *, capture_headers=False):
    profile, catalog = (read_pinned(*pin) for pin in (packet.profile, STRATZ_CATALOG))
    state, builds, clocks, profiles, _ = header_context()
    require(state['sourcePinsSha256'] == profile['sourcePinsSha256'] and {BUILD, packet.build}.isdisjoint(profiles),
            'Training corpus or prior profile changed')
    sources = state['sources']
    maps = index(sources['history']['maps'])
    if packet.build != BUILD:
        require(profile['inputs'].get(PROFILE[0].as_posix()) == PROFILE[1], 'Earlier profile chain changed')
        initial = read_pinned(*PROFILE)
        client_6715, profiles[BUILD] = load_profile(sources)
        require(client_6715 == initial['client'], 'Earlier client profile changed')
    client, profiles[packet.build] = load_profile(sources, PROFILES[packet.build])
    require(client == profile['client'], 'Verified client changed')

    prior = profile
    if packet.base != packet.profile:
        prior = read_pinned(*packet.base)
        require(prior['sourcePinsSha256'] == state['sourcePinsSha256']
                and prior['inputs'].get(packet.profile[0].as_posix()) == packet.profile[1], 'Prior history chain changed')
    for path, digest in packet.earlier:
        require(prior['inputs'].get(path.as_posix()) == digest, 'Earlier history chain changed')
        earlier = read_pinned(path, digest)
        require(earlier['sourcePinsSha256'] == state['sourcePinsSha256'], 'Earlier corpus changed')
        add_observations(earlier, builds, clocks)
    if packet.base != packet.profile:
        add_observations(prior, builds, clocks)

    key = json.dumps(['opendota', packet.series], separators=(',', ':'))
    event = prior['nextDreamLeague28Plan']
    ids = sorted(packet.locators)
    clock_ids = sorted({mid for history in packet.donors.values()
                        for mid in ([history] if isinstance(history, str) else history)})
    if any(isinstance(history, list) for history in packet.donors.values()):
        prior_target, = [g for g in prior['targetSeries'] if g['seriesKey'] == key]
        pending = [d['matchId'] for d in prior_target['drafts'] if not d['complete']]
        candidates = prior['combinedHistoryCandidates']
        require(all(history in candidates[mid]['options'] for mid, history in packet.donors.items())
                and ids == [mid for mid in clock_ids if mid not in builds], 'Combined history or request plan changed')
        group = dict(series=key, targets=prior_target['valveMembership']['sourceMapIds'], pending=pending,
                     verifiedHistory={mid: candidates[mid]['verifiedHistoryIds'] for mid in pending},
                     historyToVerify=packet.donors, newHeaderIds=ids, newClockIds=clock_ids)
    else:
        planned, = [b for b in event['batches'] if b['buildHypothesis'] == packet.build]
        group, = [g for g in planned['batch'] if g['series'] == key]
    membership = state['membership'][key]
    require(event['providerLeagueId'] == LEAGUE and event['window'] == 'train'
            and group['targets'] == membership['sourceMapIds']
            and group['historyToVerify'] == packet.donors and set(packet.donors) <= set(group['pending'])
            and sorted(group['newHeaderIds']) == ids and sorted(group['newClockIds']) == clock_ids
            and membership['status'] == 'complete_map_list', 'Target or request plan changed')
    batch = dict(buildHypothesis=packet.build, batch=[group], headerIds=ids, clockIds=clock_ids)

    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Unexpected Valve archive')
    origins, evidence = {}, {}
    for mid, digest in packet.locators.items():
        path = packet.cache / f'opendota-{mid}.json'
        donor = maps[mid]
        url = verify_locator(donor, read_pinned(path, digest), league=LEAGUE)
        sid = donor['seriesId']
        members = {m['matchId'] for m in maps.values() if m['seriesId'] == sid}
        source_series = source_membership(archive, members, sid, check_score=True)
        if mid in group['targets']:
            require(sid == packet.series and source_series == membership, 'Unverified target series')
        else:
            require(sid != packet.series and source_series['status'] in {'complete_map_list', 'different_map_list'}
                    and mid in source_series['sourceMapIds'] and not source_series['extraLocal'],
                    'Unverified historical map membership')
        origins[mid] = dict(url=url, sourceSha256=donor['receiptSha256'])
        evidence[mid] = dict(path=path.as_posix(), sha256=digest, corpusSha256=donor['receiptSha256'],
                             valveMembership=source_series)

    receipts, hashes = {}, {}
    urls = {mid: row['url'] for mid, row in origins.items()}
    if capture_headers:
        capture(maps, urls, packet.cache)
    load_receipts(packet.cache, ids, receipts, hashes)
    needed = required_clocks(batch, sources, maps, urls, receipts, builds, clocks, verified_client_profiles=profiles)
    if capture_headers:
        return needed
    require({p.stem for p in packet.cache.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(packet.cache, ('stratz-' + mid for mid in needed), receipts, hashes)
    versions = {row['versionId'] for row in catalog['maps'].values() if row['patchName'] == '7.40c'}
    require(versions == {183}, 'STRATZ version catalog differs')
    version, = versions

    inputs = {**prior['inputs'], **{path.as_posix(): digest for path, digest in (packet.base, STRATZ_CATALOG)}}
    baseline = {w: r['after'] for w, r in prior['windows'].items()}
    events = [dict(providerLeagueId=LEAGUE, window='train', batches=[batch])]
    report, before, after = review_batches(
        dict(events=events, sourcePinsSha256=state['sourcePinsSha256']), receipts, sources, builds, clocks, origins,
        [valve], baseline, inputs, report_format=packet.format, check_score=True,
        versions={LEAGUE: {packet.build: version}}, verified_client_profiles=profiles)
    target, = report['targetSeries']
    initial = training_whole_series(state, before)
    require(target['valveMembership'] == membership and initial == prior['trainingWholeSeries']['after']
            and all(after[mid]['window'] == 'train' for mid in report['newlyCoveredMaps']),
            'Target membership, baseline or coverage changed')
    updated = training_events(state, after, builds, clocks, profiles)
    next_event, = [e for e in updated if e['providerLeagueId'] == LEAGUE]
    report.update(trainingWholeSeries=dict(before=initial, after=training_whole_series(state, after)),
                  requestPlan=batch, recoveredLocators=evidence, replayRequests=len(ids), stratzRequests=len(needed),
                  stratzProviderVersion=version, receiptSha256=hashes, nextDreamLeague28Plan=next_event,
                  trainingBatches=describe_batches(updated, recovery_rows(updated, maps, [], root)))
    if packet.inspect_combined_history:
        archive_at = max(int(datetime.fromisoformat(client[k]).timestamp())
                         for k in ('steamTrackingCommitAt', 'dotabuffCommitAt')) * 10**6
        meta = index(sources['meta'])
        pool = [m for m in historical_pool(maps, builds, build=packet.build)
                if meta[m['matchId']]['leagueId'] == next_event['leagueId']
                and (builds.get(m['matchId']) == packet.build or int(m['startedAtUs']) >= archive_at)]
        report['combinedHistoryCandidates'] = {
            d['matchId']: combined_history(maps[d['matchId']], pool, builds, clocks, packet.build)
            for d in target['drafts'] if not d['complete']}
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    parser.add_argument('--batch', choices=PACKETS, default='first')
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    packet = PACKETS[args.batch]
    result = review(args.archive_root, packet, capture_headers=args.mode == 'capture')
    if args.mode == 'capture':
        print(json.dumps(result))
        raise SystemExit(0)
    if args.mode == 'write':
        save(packet.output, result)
    else:
        require(result == json.loads(packet.output.read_bytes()), 'Published history report differs')
    print(json.dumps(result['trainingWholeSeries']))
