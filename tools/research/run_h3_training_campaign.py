"""Advance an approved H3 development collection by one series per invocation."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re

from audit_h3_expansion import index
from collect_h3_replay_batch import (
    COLLECTION_FORMAT, FROZEN_LOCATORS, Collection, canonical, collect, digest, locked, write_atomic,
)
from plan_h3_series_requests import EVENTS
from plan_h3_training_follow_up import rank
from prepare_h3_training_collection import collection_context
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague25_profiles import archive_time
from review_h3_dreamleague25_6332 import VERSION_CATALOGUE
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require
from run_h3_replay_collection_queue import MAX_ATTEMPTS, NODE, cooldown_active
from run_h3_replay_queue import BATCH, valid_digest


POLICIES = Path('docs/evidence/h3-training-campaigns')
FORMAT = 'h3-training-campaign-progress-v1'
TERMINAL = {'exhausted', 'budgetReached'}


def load_campaign(name):
    require(len(name) <= 63 and BATCH.fullmatch(name), 'Invalid campaign name')
    raw = (POLICIES / f'{name}.json').read_bytes()
    policy = json.loads(raw)
    require(policy['format'] == 'h3-training-campaign-v1' and policy['name'] == name
            and policy['scope'] == 'exposed_development_only'
            and re.fullmatch(r'[0-9]{4,8}', policy['build'])
            and re.fullmatch(r'[0-9]{1,9}', policy['providerLeagueId'])
            and type(policy['maxSeries']) is int and 1 <= policy['maxSeries'] <= 30
            and type(policy['maxPlannedSourceChecks']) is int and 1 <= policy['maxPlannedSourceChecks'] <= 200,
            'Invalid campaign policy')
    archive = policy['archive']
    require(archive['directory'].startswith('.tools/h3-') and len(Path(archive['directory']).parts) == 2
            and set(archive['files']) == {'tracker-commits.json', 'dotabuff-commits.json', 'steam.inf',
                                         'pak01_dir.txt', 'npc_heroes.txt'}
            and all(valid_digest(value) for value in archive['files'].values()), 'Invalid archived inputs')
    state, builds, clocks, profiles, initial, rows, baseline, _ = collection_context(policy['afterSeriesId'])
    sources = state['sources']
    root = Path(archive['directory'])
    client, profile = read_archived_profile(
        sources, build=policy['build'], cache=root, hashes=archive['files'],
        tracker_revision=archive['trackerRevision'], dotabuff_revision=archive['dotabuffRevision'])
    log = read_pinned(root / 'tracker-commits.json', archive['files']['tracker-commits.json'])
    following = min((row for row in log if row['commit']['committer']['date'] > client['steamTrackingCommitAt']),
                    key=lambda row: row['commit']['committer']['date'])
    start = max(client['steamTrackingCommitAt'], client['dotabuffCommitAt'])
    end = following['commit']['committer']['date']
    require(following['sha'] == archive['nextTrackerRevision'] and archive_time(start) < archive_time(end),
            'Invalid archive search window')
    client = {**client, 'requestSearchWindow': {'startAt': start, 'endAt': end}, 'heroes': len(profile)}
    events = read_pinned(*EVENTS)
    event, = [row for row in events['events'] if row['providerLeagueId'] == policy['providerLeagueId']]
    meta = index(sources['meta'])
    maps = index(sources['history']['maps'])
    bounds = (archive_time(start), archive_time(end))
    eligible = {mid for mid, row in maps.items()
                if meta[mid]['leagueId'] == event['leagueId'] and bounds[0] <= int(row['startedAtUs']) < bounds[1]}
    locators = {mid: maps[mid]['receiptSha256'] for mid in sorted(eligible)
                if (FROZEN_LOCATORS / f'opendota-{mid}.json').is_file()}
    for mid, checksum in locators.items():
        read_pinned(FROZEN_LOCATORS / f'opendota-{mid}.json', checksum)
    catalogue = read_pinned(*VERSION_CATALOGUE)['catalog']
    require(sha256(catalogue['body'].encode()).hexdigest() == catalogue['sha256'], 'Version catalogue differs')
    versions = json.loads(catalogue['body'])['data']['constants']['gameVersions']
    return dict(policy=policy, policySha256=sha256(raw).hexdigest(), state=state, sources=sources,
                builds=builds, clocks=clocks, profile=profile, profiles={**profiles, policy['build']: profile},
                initial=initial, rows=rows, baseline=baseline, maps=maps, eligible=eligible, locators=locators,
                bounds=bounds, events=events, event=event, client=client, versions=versions)


def new_progress(context):
    return dict(format=FORMAT, name=f"h3-coverage-{context['policy']['name']}.json",
                campaign=context['policy']['name'], scope=context['policy']['scope'],
                policySha256=context['policySha256'], sourcePinsSha256=context['state']['sourcePinsSha256'],
                archiveProfile=context['client'], strictEligibleMaps=context['initial']['strictEligibleMaps'],
                baseline={key: context['baseline'][key] for key in ('maps', 'wholeSeries')},
                status='running', rounds=[], pending=None)


def coverage(progress):
    accepted = [item for item in progress['rounds'] if item['decision'] == 'accepted']
    return dict(maps=progress['baseline']['maps'] + sum(len(item['targets']) for item in accepted),
                wholeSeries=progress['baseline']['wholeSeries'] + len(accepted))


def select_plan(context, progress, builds, clocks):
    policy, build = context['policy'], context['policy']['build']
    seen = {record['seriesId'] for record in progress['rounds']}
    targets = [row for row in context['state']['targets'] if json.loads(row['series'])[1] not in seen]
    state = {**context['state'], 'targets': targets}
    _, _, candidates = rank(state, context['rows'], builds, clocks, {build: context['profile']},
                            {build: context['bounds']}, context['events'], Path('.tools'),
                            league_scope=context['event']['leagueId'], frozen_locators=context['locators'])
    candidates = [row for row in candidates
                  if set(row['targets'] + row['confirmedEarlyIds'] + row['candidateEarlyIds']) <= context['eligible']]
    if not candidates:
        return None, 'exhausted'
    spent = sum(row['sourceChecks'] for row in progress['rounds'])
    candidate = next((row for row in candidates if spent + row['sourceChecks'] <= policy['maxPlannedSourceChecks']), None)
    if candidate is None or len(progress['rounds']) >= policy['maxSeries']:
        return None, 'budgetReached'
    version = max((row for row in context['versions']
                   if row['asOfDateTime'] * 10**6 <= int(candidate['earliestTargetAtUs'])),
                  key=lambda row: row['asOfDateTime'])
    require(version['id'] == policy['providerGameVersionId'], 'Provider version differs from policy')
    headers = candidate['headerIds']
    return dict(format=COLLECTION_FORMAT, sourcePinsSha256=progress['sourcePinsSha256'],
                policySha256=progress['policySha256'], window='train', leagueId=policy['providerLeagueId'],
                seriesId=candidate['seriesId'], build=build, providerGameVersionId=version['id'],
                group={'targets': candidate['targets'], 'pending': candidate['targets']},
                historyCutoffAtUs=candidate['earliestTargetAtUs'],
                donors=sorted(candidate['confirmedEarlyIds'] + candidate['candidateEarlyIds']), headerIds=headers,
                possibleClockIds=candidate['possibleClockIds'],
                frozenLocators={mid: context['locators'][mid] for mid in headers if mid in context['locators']},
                sourceChecks=candidate['sourceChecks']), 'running'


def advance(context, progress, state_dir, credential=None, *, node=NODE):
    cache = state_dir / 'receipts'
    cache.mkdir(exist_ok=True)
    path = state_dir / 'progress.json'
    builds, clocks = context['builds'].copy(), context['clocks'].copy()
    for record in progress['rounds']:
        add_observations(record, builds, clocks)
    if progress['status'] in TERMINAL or cooldown_active(cache):
        return progress

    plan, status = select_plan(context, progress, builds, clocks)
    if plan is None:
        require(progress['pending'] is None, 'Pending campaign plan disappeared')
        progress['status'] = status
        write_atomic(path, canonical(progress))
        return progress
    pending = progress['pending']
    if pending is None:
        pending = progress['pending'] = {'plan': plan, 'attempts': 0, 'providerAttempts': {}}
    require(pending['plan'] == plan, 'Pending campaign plan changed')
    collector = Collection(cache)
    record = dict(seriesId=plan['seriesId'], targets=plan['group']['targets'], sourceChecks=plan['sourceChecks'],
                  headers={}, historicalClocks={}, plan=plan, planSha256=digest(plan))
    if pending['attempts'] < MAX_ATTEMPTS:
        pending['attempts'] += 1
        write_atomic(path, canonical(progress))
        online_builds, online_clocks = builds.copy(), clocks.copy()
        try:
            report = collect(plan, context['maps'], online_builds, online_clocks, context['profile'], collector,
                             env_file=credential, node=node)
        except (OSError, ValueError, KeyError, TypeError) as error:
            pending['lastError'] = str(error)[:350]
        else:
            verified_builds, verified_clocks = builds.copy(), clocks.copy()
            check = Collection(cache, offline=True)
            replayed = collect(plan, context['maps'], verified_builds, verified_clocks, context['profile'], check)
            require(report == replayed and online_builds == verified_builds and online_clocks == verified_clocks,
                    'Offline replay differs')
            verified, verified_rows = audit_rows(context['sources'], verified_builds, verified_clocks,
                                                  verified_client_profiles=context['profiles'])
            if report['ready']:
                require(verified['strictEligibleMaps'] == progress['strictEligibleMaps']
                        and all(verified_rows[mid]['complete'] for mid in record['targets']),
                        'Ready series disagrees with training audit')
                expected_series = {item['seriesId'] for item in progress['rounds'] if item['decision'] == 'accepted'}
                expected_series.add(record['seriesId'])
                whole = training_whole_series(context['state'], verified_rows)
                require(expected_series <= {json.loads(key)[1] for key in whole['series']}, 'Whole series audit differs')
            record.update(decision='accepted' if report['ready'] else 'insufficientEvidence', result=report,
                          headers={mid: {'serverBuild': value} for mid, value in verified_builds.items()
                                   if mid not in builds},
                          historicalClocks={mid: value for mid, value in verified_clocks.items() if mid not in clocks})
        for provider, attempts in collector.requests.items():
            pending['providerAttempts'][provider] = pending['providerAttempts'].get(provider, 0) + attempts
    if 'decision' not in record:
        if pending['attempts'] < MAX_ATTEMPTS or cooldown_active(cache):
            write_atomic(path, canonical(progress))
            return progress
        record.update(decision='collectionFailed', error=pending.get('lastError', 'Interrupted provider request'))
    record['providerAttempts'] = pending['providerAttempts']
    progress['rounds'].append(record)
    progress['pending'] = None
    write_atomic(path, canonical(progress))
    return progress


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('plan', 'run'))
    parser.add_argument('--campaign', required=True)
    parser.add_argument('--state', type=Path)
    parser.add_argument('--credential', type=Path)
    args = parser.parse_args()
    context = load_campaign(args.campaign)
    initial = new_progress(context)
    if args.mode == 'plan':
        plan, status = select_plan(context, initial, context['builds'], context['clocks'])
        return dict(archive=context['client'], baseline=initial['baseline'], status=status, plan=plan)
    require(args.state is not None, 'Missing campaign state directory')
    args.state.mkdir(parents=True, exist_ok=True)
    with locked(args.state):
        path = args.state / 'progress.json'
        progress = json.loads(path.read_bytes()) if path.exists() else initial
        require(all(progress[key] == initial[key] for key in ('format', 'name', 'policySha256', 'sourcePinsSha256',
                                                              'baseline', 'strictEligibleMaps')),
                'Campaign state differs from approved snapshot')
        return advance(context, progress, args.state, args.credential)


if __name__ == '__main__':
    result = main()
    print(json.dumps({**result, 'trainingWholeSeries': coverage(result)} if 'rounds' in result else result))
