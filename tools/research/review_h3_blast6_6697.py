"""Reproduce the verified hero profile and earlier history for BLAST Slam VI build 6697."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from plan_h3_receipt_recovery import recovery_state
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_blast6_6694 import (
    BIRMINGHAM, BRACKETS, FOLLOW_UP, HEADERS, LEAGUE, PRIOR, WALLACHIA, verify_locator,
)
from review_h3_blast6_6694 import FILES as FILES_6694, REPORT as REPORT_6694
from review_h3_dreamleague_6791 import historical_pool, inspect_target, read_archived_profile
from review_h3_dreamleague_two_series import changed_coverage, record_evidence
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save
from review_h3_wallachia8_6774 import covering_pairs


BUILD = '6697'
TARGET = '8678737586'
DONORS = ('8678359390', '8678479418')
CACHE = Path('.tools/h3-blast6-6697')
REPORT = Path('docs/evidence/s3-04-h3-blast6-6697.json')
PREVIOUS = (REPORT_6694, 'a58ff62fc0a4445838a29035d884fcf569ee17fc8f5a84c83ccdd25e6b89755e')
TRACKER = '4d384a7a2a2cf7fd7f0a089ace15a265dee489f0'
DOTABUFF = 'de9cde56e1717f18f046ff39adc4236c635f136b'
FILES = {
    **FILES_6694,
    'steam.inf': '711c64913765a3d6a35ed224bfa4243c0936eeb06e08e2162024ffa8cd00dc49',
    'pak01_dir.txt': 'aed9643316ef7346095eaee2f570aa8b2dc1d4e31e68ae71b19d48475711e084',
}
LOCATORS = {
    '8678359390': '683a7c06dd70f788559d0569f1c08a06c3d130a950cbe20c0362153b706ef435',
    '8678479418': '4b7090d6a668ca6dbca752ae6b3843915b8f3dbd26664a85fe5757a9d8f49e8f',
}


def confirmed_history(donor):
    mid = donor['matchId']
    raw_hash = LOCATORS[mid]
    url = verify_locator(donor, read_pinned(CACHE / f'opendota-{mid}.json', raw_hash))
    records = {name: (CACHE / f'{name}.json').read_bytes() for name in (mid, f'stratz-{mid}')}
    replay = json.loads(records[mid])
    require(replay['url'] == url, 'Replay differs from verified locator')
    header = captured_header(mid, dict(donor, receiptSha256=raw_hash), replay)
    require(header['serverBuild'] == BUILD, 'History uses another build')
    clock = clock_row(donor, json.loads(records[f'stratz-{mid}']), True, league=int(LEAGUE), version=183)
    return dict(matchId=mid, originalProjectionSha256=donor['receiptSha256'], locatorPayloadSha256=raw_hash,
                serverBuild=BUILD, replayHeaderSha256=header['headerSha256'], historicalClock=clock,
                receiptSha256={name: digest(raw) for name, raw in records.items()})


def review():
    previous, first_batch = read_pinned(*PREVIOUS), read_pinned(*HEADERS)
    state = recovery_state(Path('.tools'))
    require(state['sourcePinsSha256'] == previous['sourcePinsSha256'] == first_batch['sourcePinsSha256'],
            'H3 corpus changed')
    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    target = maps[TARGET]
    builds, clocks = state['builds'], state['clocks']
    for pin in (PRIOR, FOLLOW_UP, BIRMINGHAM, WALLACHIA, HEADERS):
        add_observations({'historicalClocks': {}, **read_pinned(*pin)}, builds, clocks)
    old_history = previous['reviewedHistory']
    old_id = old_history['matchId']
    record_evidence(builds, old_id, old_history['serverBuild'])
    record_evidence(clocks, old_id, {k: old_history['historicalClock'][k] for k in ('parsedDateTime', 'statsDateTime')})
    initial, before = audit_rows(sources, builds, clocks)
    require(training_whole_series(state, before) == previous['trainingWholeSeries'], 'Training coverage baseline differs')

    client, profiles = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                             tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    archive_at = int(datetime.fromisoformat(client['steamTrackingCommitAt']).timestamp()) * 10**6
    pool = historical_pool(maps, builds, build=BUILD)
    probe = inspect_target(target, pool, meta, builds, clocks, profiles, archive_at, build=BUILD)
    candidates = [maps[mid] for mid in probe['potentialHistoryAfterArchiveCommitIds']]
    pairs = covering_pairs(target, [], candidates)
    require(set(DONORS) in [{m['matchId'] for m in pair} for pair in pairs], 'Unplanned history pair')

    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    verified = {
        row['matchId']: source_membership(archive, {row['matchId']}, row['seriesId'], check_score=True)
        for row in [target, *candidates]
    }
    prior_target, = [g for g in first_batch['targetSeries'] if g['matchId'] == TARGET]
    require(verified[TARGET] == prior_target['valveMembership'] and verified[TARGET]['bestOf'] == 1
            and all(row['status'] == 'complete_map_list' for row in verified.values()), 'Valve membership differs')

    history = [confirmed_history(maps[mid]) for mid in DONORS]
    for evidence in history:
        mid, clock = evidence['matchId'], evidence['historicalClock']
        require(processed_before(clock, int(target['startedAtUs'])), 'History is late')
        record_evidence(builds, mid, evidence['serverBuild'])
        record_evidence(clocks, mid, {k: clock[k] for k in ('parsedDateTime', 'statsDateTime')})
    current, after = audit_rows(sources, builds, clocks, verified_client_profiles={BUILD: profiles})
    row = after[TARGET]
    gained = changed_coverage(before, after)
    require(row['window'] == 'train' and row['series'] == prior_target['seriesKey']
            and set(row['timely']) == set(DONORS) and set(gained) == {TARGET}, 'Recheck the coverage delta')
    inputs = {**previous['inputs'], str(PREVIOUS[0]): PREVIOUS[1],
              **{str(CACHE / f'opendota-{mid}.json'): sha for mid, sha in LOCATORS.items()}}
    return dict(format='h3-blast6-6697-review-v1', scope='exposed_development_only', client=client, inputs=inputs,
                sourcePinsSha256=state['sourcePinsSha256'], sourceFiles=FILES,
                archiveCommitDateUsedAsSearchHint=True, target=row,
                internalLeagueId=meta[TARGET]['leagueId'], valveLeagueId=LEAGUE,
                verifiedValveMembership=verified, postArchiveUpperBound=coverage(candidates, target),
                twoMapSupplements=pairs, reviewedHistory=history,
                verifiedHistoryCoverage=coverage([maps[mid] for mid in row['timely']], target),
                newlyCoveredMaps=gained,
                trainingWholeSeries=dict(before=previous['trainingWholeSeries'], after=training_whole_series(state, after)),
                windows={w: dict(before=result['complete'], after=current['windows'][w]['complete'])
                         for w, result in initial['windows'].items()},
                strictEligibleMaps=current['strictEligibleMaps'], trainingPerformed=False,
                outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    mode = parser.parse_args().mode
    result = review()
    if mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published BLAST 6697 report differs')
    print(json.dumps(result['trainingWholeSeries']))
