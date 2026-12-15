"""Advance an approved H3 development collection by one series per invocation."""

import argparse
from hashlib import sha1, sha256
import json
from pathlib import Path
import re

from audit_h3_expansion import index, merge_verified_profiles
from collect_h3_replay_batch import (
    COLLECTION_FORMAT, FROZEN_LOCATORS, Collection, canonical, collect, digest, locked, write_atomic,
)
from plan_h3_series_requests import EVENTS
from plan_h3_training_follow_up import MAX_SUPPLEMENTS, rank
from prepare_h3_training_collection import collection_context
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague25_profiles import archive_time
from review_h3_dreamleague25_6332 import VERSION_CATALOGUE
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_ewc_clocks import processed_before
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from run_h3_replay_collection_queue import MAX_ATTEMPTS, NODE, cooldown_active
from run_h3_replay_queue import BATCH, valid_digest


POLICIES = Path('docs/evidence/h3-training-campaigns')
FORMAT = 'h3-training-campaign-progress-v1'
TERMINAL = {'exhausted', 'budgetReached'}


def read_policy(name):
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
    if 'targetSeriesId' in policy:
        require(isinstance(policy['targetSeriesId'], str)
                and re.fullmatch(r'[1-9][0-9]{0,18}', policy['targetSeriesId']) and policy['maxSeries'] == 1,
                'Invalid single-series campaign scope')
    max_supplements = policy.get('maxSupplementalMaps', MAX_SUPPLEMENTS)
    require(type(max_supplements) is int and MAX_SUPPLEMENTS <= max_supplements <= 4
            and (max_supplements == MAX_SUPPLEMENTS or 'targetSeriesId' in policy),
            'Invalid campaign history budget')
    archive = policy['archive']
    require(archive['directory'].startswith('.tools/h3-') and len(Path(archive['directory']).parts) == 2
            and set(archive['files']) == {'tracker-commits.json', 'dotabuff-commits.json', 'steam.inf',
                                         'pak01_dir.txt', 'npc_heroes.txt'}
            and all(valid_digest(value) for value in archive['files'].values())
            and ('continuitySha256' not in archive or valid_digest(archive['continuitySha256'])),
            'Invalid archived inputs')
    return policy, sha256(raw).hexdigest()


def revision_time(row):
    return row['commit']['committer']['date']


def verified_archive_end(archive, root, client, build):
    log = read_pinned(root / 'tracker-commits.json', archive['files']['tracker-commits.json'])
    following = sorted((row for row in log if revision_time(row) > client['steamTrackingCommitAt']),
                       key=revision_time)
    if 'continuitySha256' not in archive:
        require(following and following[0]['sha'] == archive['nextTrackerRevision'],
                'Invalid archive search window')
        return revision_time(following[0]), {}

    proof = read_pinned(root / 'tracker-continuity.json', archive['continuitySha256'])
    equivalent = proof['equivalentRevisions']
    revisions = [entry['revision'] for entry in equivalent]
    require(revisions and len(following) > len(revisions)
            and [row['sha'] for row in following[:len(revisions) + 1]] == [*revisions, archive['nextTrackerRevision']]
            and all(row['commit']['message'].startswith(f'{build} |') for row in following[:len(revisions)]),
            'Invalid archive search window')

    resources = {}
    for name in ('steam.inf', 'pak01_dir.txt'):
        raw = (root / name).read_bytes()
        require(sha256(raw).hexdigest() == archive['files'][name], 'Archived source digest differs')
        resources[name] = len(raw), sha1(f'blob {len(raw)}\0'.encode() + raw, usedforsecurity=False).hexdigest()
    for entry in equivalent:
        require(entry['files'].keys() == resources.keys(), 'Archived Tracker resource differs')
        for name, (size, blob) in resources.items():
            path = f'game/dota/{name}'
            source = entry['files'][name]
            origin = f"https://raw.githubusercontent.com/SteamTracking/GameTracking-Dota2/{entry['revision']}/{path}"
            require(source['type'] == 'file' and source['path'] == path and source['size'] == size
                    and source['sha'] == blob and source['download_url'] == origin, 'Archived Tracker resource differs')

    dotabuff = read_pinned(root / 'dotabuff-commits.json', archive['files']['dotabuff-commits.json'])
    next_dotabuff = min((row for row in dotabuff if revision_time(row) > client['dotabuffCommitAt']),
                        key=revision_time, default=None)
    require(next_dotabuff is not None and next_dotabuff['sha'] == proof['nextDotabuffRevision'],
            'Invalid archive search window')
    end = min(revision_time(following[len(revisions)]), revision_time(next_dotabuff))
    return end, dict(equivalentTrackerRevisions=revisions, nextDotabuffRevision=next_dotabuff['sha'],
                     trackerContinuitySha256=archive['continuitySha256'])


def load_profile(policy, sources):
    archive = policy['archive']
    root = Path(archive['directory'])
    client, profile = read_archived_profile(
        sources, build=policy['build'], cache=root, hashes=archive['files'],
        tracker_revision=archive['trackerRevision'], dotabuff_revision=archive['dotabuffRevision'])
    start = max(client['steamTrackingCommitAt'], client['dotabuffCommitAt'])
    end, continuity = verified_archive_end(archive, root, client, policy['build'])
    require(archive_time(start) < archive_time(end), 'Invalid archive search window')
    client = {**client, **continuity, 'requestSearchWindow': {'startAt': start, 'endAt': end}, 'heroes': len(profile)}
    return client, profile, (archive_time(start), archive_time(end))


def load_receipt_seed(policy, eligible):
    seed = policy.get('receiptSeed')
    if seed is None:
        return {}
    require(isinstance(seed, dict) and seed.keys() == {'directory', 'files'}
            and isinstance(seed['directory'], str)
            and re.fullmatch(r'\.tools/h3-[a-z0-9][a-z0-9-]*', seed['directory'])
            and isinstance(seed['files'], dict), 'Invalid campaign receipt seed')
    root = Path(seed['directory'])
    receipts = {}
    for name, checksum in seed['files'].items():
        match = re.fullmatch(r'(?:(?:opendota|stratz)-)?([0-9]+)\.json', name)
        require(match and match[1] in eligible and valid_digest(checksum), 'Invalid seeded campaign receipt')
        raw = (root / name).read_bytes()
        require(sha256(raw).hexdigest() == checksum, f'Seeded campaign receipt checksum differs: {name}')
        receipts[name] = raw
    return receipts


def seed_series_receipts(cache, receipts, plan):
    if not receipts:
        return
    names = {f'{prefix}{mid}.json' for mid in plan['headerIds'] for prefix in ('', 'opendota-')}
    names.update(f'stratz-{mid}.json' for mid in plan['possibleClockIds'])
    for name in sorted(names & receipts.keys()):
        path = cache / name
        raw = receipts[name]
        if path.exists():
            require(path.read_bytes() == raw, f'Cached campaign receipt differs from seed: {name}')
        else:
            write_atomic(path, raw)


def seeded_replay_builds(receipts, maps, builds):
    observed = {}
    for name, raw in receipts.items():
        mid = Path(name).stem
        if mid in maps:
            header = captured_header(mid, maps[mid], json.loads(raw))
            build = header['serverBuild']
            if build is not None:
                require(builds.get(mid, build) == build, f'Seeded build conflicts with previous campaign: {mid}')
                observed[mid] = build
    return observed


def campaign_predecessors(policy):
    chain = []
    seen = {policy['name']}
    reference = policy.get('previousCampaign')
    while reference is not None:
        require(set(reference) == {'name', 'reportSha256'} and reference['name'] not in seen
                and valid_digest(reference['reportSha256']), 'Invalid campaign predecessor')
        name, checksum = reference['name'], reference['reportSha256']
        previous, policy_sha = read_policy(name)
        report_path = POLICIES.parent / f's3-04-h3-{name}-campaign-result.json'
        report = read_pinned(report_path, checksum)
        require(previous['afterSeriesId'] == policy['afterSeriesId'] and report['format'] == FORMAT
                and report['campaign'] == name and report['scope'] == previous['scope']
                and report['policySha256'] == policy_sha and report['status'] in TERMINAL
                and report['pending'] is None, 'Predecessor is not a completed campaign on the same corpus')
        seen.add(name)
        chain.append((previous, report))
        reference = previous.get('previousCampaign')
    return reversed(chain)


def inherit_campaigns(policy, state, builds, clocks, profiles, initial, rows, baseline):
    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    catalogue = read_pinned(*EVENTS)
    leagues = {row['providerLeagueId']: row['leagueId'] for row in catalogue['events']}
    counts = ('maps', 'wholeSeries')
    for previous, report in campaign_predecessors(policy):
        require(report['sourcePinsSha256'] == state['sourcePinsSha256']
                and report['strictEligibleMaps'] == initial['strictEligibleMaps']
                and report['baseline'] == {key: baseline[key] for key in counts}, 'Predecessor baseline differs')
        client, profile, _ = load_profile(previous, sources)
        require(client == report['archiveProfile'], 'Predecessor client archive differs')
        build, league = previous['build'], previous['providerLeagueId']
        profiles.update(merge_verified_profiles(profiles, {build: profile}))
        accepted, seen = set(), set()
        for record in report['rounds']:
            series, targets, plan = record['seriesId'], record['targets'], record['plan']
            key = json.dumps(['opendota', series], separators=(',', ':'))
            membership = state['membership'][key]
            require(series not in seen and membership['status'] == 'complete_map_list'
                    and membership['valveSeriesId'] == series and set(membership['sourceMapIds']) == set(targets)
                    and len(targets) == len(set(targets)) and all(rows[mid]['window'] == 'train'
                    and rows[mid]['series'] == key for mid in targets), 'Predecessor series membership differs')
            seen.add(series)
            require(plan['group']['targets'] == targets and plan['group']['pending'] == targets
                    and plan['seriesId'] == series and plan['build'] == build and plan['leagueId'] == league
                    and plan['policySha256'] == report['policySha256']
                    and plan['sourcePinsSha256'] == state['sourcePinsSha256']
                    and plan['window'] == 'train' and digest(plan) == record['planSha256']
                    and set(record['headers']) <= set(plan['headerIds'])
                    and set(record['historicalClocks']) <= set(plan['possibleClockIds'])
                    and all(meta[mid]['leagueId'] == leagues[league] for mid in targets + plan['donors']),
                    'Predecessor observation scope differs')
            cutoff = min(int(maps[mid]['startedAtUs']) for mid in targets)
            require(int(plan['historyCutoffAtUs']) == cutoff, 'Predecessor cutoff differs')
            add_observations(record, builds, clocks)
            if record['decision'] == 'accepted':
                result = record['result']
                require(result['ready'] is True and result['planSha256'] == record['planSha256']
                        and [row['matchId'] for row in result['targets']] == targets and key not in baseline['series']
                        and all(row['build'] == builds.get(row['matchId']) == build and row['profile'] is not None
                                and row['history']['covered'] is True and row['history']['historyIds']
                                and all(mid in plan['donors'] and builds.get(mid) == build and mid in clocks
                                        and processed_before(clocks[mid], cutoff) for mid in row['history']['historyIds'])
                                for row in result['targets']), 'Predecessor accepted series lacks timely evidence')
                accepted.update(targets)
            else:
                require(record['decision'] in {'insufficientEvidence', 'collectionFailed'},
                        'Invalid predecessor decision')
        audited, verified_rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
        require(audited['strictEligibleMaps'] == initial['strictEligibleMaps']
                and all(verified_rows[mid]['complete'] for mid in accepted), 'Predecessor coverage audit differs')
        rows = {**rows, **{mid: verified_rows[mid] for mid in accepted}}
        baseline = training_whole_series(state, rows)
        require(report['trainingWholeSeries'] == {key: baseline[key] for key in counts},
                'Predecessor reported coverage differs')
    return rows, baseline


def load_campaign(name):
    policy, policy_sha = read_policy(name)
    state, builds, clocks, profiles, initial, rows, baseline, _ = collection_context(policy['afterSeriesId'])
    sources = state['sources']
    client, profile, bounds = load_profile(policy, sources)
    if policy.get('previousCampaign'):
        rows, baseline = inherit_campaigns(policy, state, builds, clocks, profiles, initial, rows, baseline)
    events = read_pinned(*EVENTS)
    event, = [row for row in events['events'] if row['providerLeagueId'] == policy['providerLeagueId']]
    meta = index(sources['meta'])
    maps = index(sources['history']['maps'])
    eligible = {mid for mid, row in maps.items()
                if meta[mid]['leagueId'] == event['leagueId'] and bounds[0] <= int(row['startedAtUs']) < bounds[1]}
    seed_receipts = load_receipt_seed(policy, eligible)
    locators = {mid: maps[mid]['receiptSha256'] for mid in sorted(eligible)
                if (FROZEN_LOCATORS / f'opendota-{mid}.json').is_file()}
    for mid, checksum in locators.items():
        read_pinned(FROZEN_LOCATORS / f'opendota-{mid}.json', checksum)
    catalogue = read_pinned(*VERSION_CATALOGUE)['catalog']
    require(sha256(catalogue['body'].encode()).hexdigest() == catalogue['sha256'], 'Version catalogue differs')
    versions = json.loads(catalogue['body'])['data']['constants']['gameVersions']
    return dict(policy=policy, policySha256=policy_sha, state=state, sources=sources,
                builds=builds, clocks=clocks, profile=profile, profiles=merge_verified_profiles(profiles, {policy['build']: profile}),
                initial=initial, rows=rows, baseline=baseline, maps=maps, eligible=eligible, locators=locators,
                bounds=bounds, events=events, event=event, client=client, versions=versions,
                seedReceipts=seed_receipts, seedBuilds=seeded_replay_builds(seed_receipts, maps, builds))


def new_progress(context):
    result = dict(format=FORMAT, name=f"h3-coverage-{context['policy']['name']}.json",
                campaign=context['policy']['name'], scope=context['policy']['scope'],
                policySha256=context['policySha256'], sourcePinsSha256=context['state']['sourcePinsSha256'],
                archiveProfile=context['client'], strictEligibleMaps=context['initial']['strictEligibleMaps'],
                baseline={key: context['baseline'][key] for key in ('maps', 'wholeSeries')},
                status='running', rounds=[], pending=None)
    if previous := context['policy'].get('previousCampaign'):
        result['previousCampaign'] = previous
    return result


def coverage(progress):
    accepted = [item for item in progress['rounds'] if item['decision'] == 'accepted']
    return dict(maps=progress['baseline']['maps'] + sum(len(item['targets']) for item in accepted),
                wholeSeries=progress['baseline']['wholeSeries'] + len(accepted))


def select_plan(context, progress, builds, clocks):
    policy, build = context['policy'], context['policy']['build']
    seen = {record['seriesId'] for record in progress['rounds']}
    target_series = policy.get('targetSeriesId')
    targets = []
    for row in context['state']['targets']:
        series = json.loads(row['series'])[1]
        if series not in seen and (target_series is None or series == target_series):
            targets.append(row)
    state = {**context['state'], 'targets': targets}
    _, _, candidates = rank(state, context['rows'], builds, clocks, {build: context['profile']},
                            {build: context['bounds']}, context['events'], Path('.tools'),
                            league_scope=context['event']['leagueId'], frozen_locators=context['locators'],
                            receipt_builds=context.get('seedBuilds'),
                            max_supplements=policy.get('maxSupplementalMaps', MAX_SUPPLEMENTS))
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
        seed_series_receipts(cache, context.get('seedReceipts', {}), plan)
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
