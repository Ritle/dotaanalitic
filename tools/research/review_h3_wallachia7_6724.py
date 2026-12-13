"""Recalculate the retrospective training queue with the archived Wallachia 7 profile."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_receipt_recovery import recovery_state, recovery_rows, describe_batches
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_development_checkpoint import PINS, training_observations
from review_h3_dreamleague_6791 import historical_pool, read_archived_profile
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7 import LEAGUE
from review_h3_wallachia7_6719 import FILES as FILES_6719
from review_h3_wallachia7_training_follow_up import PACKETS


BUILD = '6724'
CACHE = Path('.tools/h3-wallachia7-6724')
REPORT = Path('docs/evidence/s3-04-h3-wallachia7-6724-queue.json')
TRACKER = '4363cdc6567173bdfb00bce529710c9f8dfb28fa'
DOTABUFF = '492bb7dba89321e854d11621995dfec5ed7f56c8'
FILES = dict(FILES_6719, **{
    'steam.inf': '4d889ee554d6a8cdcabe7c4816482f90aa4a99d228624c93d528a07bf78a5ea5',
    'pak01_dir.txt': 'cd9822c0b5e3a1d164f332c5e3e6f17b9f911e08306afa70116411f0b123bf59',
})
EIGHTH = (PACKETS['eighth'].output, '7bf9ebecada7466f2c80842eebe0af63d28382cf1ad34cfbe7cc898896e89e9f')
TRAINING_HISTORY = (*PACKETS['eighth'].prior, EIGHTH)


def confirmed_target_search(maps, league_maps, builds, clocks, targets, metadata):
    archive_at = min(int(datetime.fromisoformat(metadata[field]).timestamp()) * 10**6
                     for field in ('steamTrackingCommitAt', 'dotabuffCommitAt'))
    pool = [m for m in historical_pool(maps, builds, build=BUILD) if m['matchId'] in league_maps]
    result = []
    for mid in sorted(targets):
        target = maps[mid]
        timely, possible = inspect_history(target, pool, clocks)
        known = [m for m in timely if builds.get(m['matchId']) == BUILD]
        known_ids = {m['matchId'] for m in known}
        candidates = [m for m in possible if m['matchId'] not in known_ids
                      and (builds.get(m['matchId']) == BUILD or int(m['startedAtUs']) >= archive_at)]
        result.append(dict(matchId=mid, seriesId=target['seriesId'],
                           verifiedHistory=coverage(known, target),
                           sameEventUpperBound=coverage([*known, *candidates], target),
                           singleCandidateIds=[m['matchId'] for m in candidates
                                               if coverage([*known, m], target)['covered']]))
    return result


def training_context():
    state = recovery_state(Path('.tools'))
    sources = state['sources']
    reports = [read_pinned(*pin) for pin in TRAINING_HISTORY]
    latest = read_pinned(*PINS['train'])
    require(all(report['sourcePinsSha256'] == state['sourcePinsSha256'] for report in (*reports, latest)),
            'Training corpus changed')
    builds, clocks, profiles = training_observations(state, latest)
    for report in reports:
        add_observations(report, builds, clocks)
    client, values = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                           tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(client['resource']['sha256'] == FILES_6719['npc_heroes.txt'] and BUILD not in profiles,
            'Unexpected archive profile')
    profiles[BUILD] = values
    return state, builds, clocks, profiles, client


def review(root):
    state, builds, clocks, profiles, client = training_context()
    last = read_pinned(*EIGHTH)
    sources = state['sources']
    maps = index(sources['history']['maps'])
    audit, rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    training = training_whole_series(state, rows)
    require(audit['strictEligibleMaps'] == last['strictEligibleMaps'], 'Strict cohort changed')
    ready = {mid for mid, row in rows.items() if row['complete']}
    events = rank_events(dict(maps=state['targets']), read_pinned(*EVENTS), sources, builds, clocks, ready,
                         state['membership'], windows=('train',), verified_client_profiles=profiles)
    wallachia, = [e for e in events if e['providerLeagueId'] == LEAGUE]
    league_maps = {m['matchId'] for m in sources['meta'] if m['leagueId'] == wallachia['leagueId']}
    targets = {row['id'] for row in state['targets'] if row['window'] == 'train' and row['id'] in league_maps
               and builds.get(row['id']) == BUILD and row['id'] not in ready}
    require(targets, 'No confirmed 6724 training targets')
    diagnostics = confirmed_target_search(maps, league_maps, builds, clocks, targets, client)
    recovery = recovery_rows(events, maps, [], root)
    return dict(format='h3-wallachia7-6724-queue-v1', scope='exposed_development_only',
                inputs={**last['inputs'], **{path.as_posix(): sha for path, sha in TRAINING_HISTORY}},
                sourcePinsSha256=state['sourcePinsSha256'], sourceFiles=FILES, client=client,
                strictEligibleMaps=audit['strictEligibleMaps'],
                trainingWholeSeries=dict(before=last['trainingWholeSeries']['after'], after=training),
                trainingMaps=audit['windows']['train']['complete']['maps'],
                previousExcluded=last['nextWallachiaPlan']['excluded'], nextWallachiaPlan=wallachia,
                archiveCommitDateUsedAsSearchHint=True, confirmed6724TargetSearch=diagnostics,
                trainingBatches=describe_batches(events, recovery), trainingPerformed=False,
                outcomesScored=False, deployable=False, replayAndStratzRequests=0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = review(args.archive_root)
    if args.mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published Wallachia 6724 queue differs')
    print(json.dumps({key: result[key] for key in ('trainingMaps', 'nextWallachiaPlan', 'trainingBatches')}))
