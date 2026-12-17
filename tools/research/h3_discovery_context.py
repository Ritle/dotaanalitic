"""Check only earlier donors and archived hero files. No target labels or admission."""
from collections import Counter
import json
from pathlib import Path

from collect_h3_replay_batch import Collection, canonical, digest, fetch_clock, require, write_atomic
from h3_discovery_profiles import check_profile, load_profile
from review_h3_ewc_clocks import body, clock_row, coverage, processed_before
from run_h3_replay_collection_queue import NODE, cooldown_active

SCRIPT = Path(__file__).with_name('capture-h3-ewc-clocks.mjs')
ERRORS = (ValueError, KeyError, TypeError, OSError, EOFError, IndexError, AttributeError)


class BudgetReached(Exception):
    pass


class ArchiveBudget(Collection):
    def receipt(self, name, provider, fetch, validate):
        if self.requests.get(provider, 0) >= 6 and not (self.cache / (name + '.json')).exists():
            raise BudgetReached()
        return super().receipt(name, provider, fetch, validate)


def validate_clock(receipt, donor, league):
    source = body(receipt)['data']['match']
    version = source['gameVersionId']
    require(type(version) is int and version > 0 and all(
        type(p[k]) is int for p in source['players'] for k in ('playerSlot', 'heroId', 'kills')),
        'Invalid STRATZ history types')
    checked = clock_row(donor, receipt, earlier=True, league=int(league), version=version)
    require(checked['parsedDateTime'] is not None and checked['statsDateTime'] is not None,
            'Incomplete processing clocks')
    return dict(**checked, gameVersionId=version)


def attempt(work, key, now, action):
    record = work.get(key, {})
    if record.get('ready') or record.get('failed') or record.get('retryAt', 0) > now:
        return record
    try:
        record = dict(ready=True, **action())
    except BudgetReached:
        return record
    except ERRORS as error:
        count = record.get('attempts', 0) + 1
        record = dict(attempts=count, failed=count >= 3, retryAt=now + 900 * count, error=type(error).__name__)
    work[key] = record
    return record


def gaps(history, target):
    measured = coverage(history, target)
    return sum(not n for n in (*measured['pairs'].values(), *measured['heroesWithKills']))


def next_donor(targets, by_target, matches, known, candidates):
    # Maximize the number of missing coverage requirements filled by a single request.
    scores = Counter()
    for mid in targets:
        ids = by_target[mid]
        earlier = [matches[i] for i in ids if i in known]
        before = gaps(earlier, matches[mid])
        if not before:
            continue
        for hid in ids:
            if hid in candidates:
                gain = before - gaps([*earlier, matches[hid]], matches[mid])
                if gain > 0:
                    scores[hid] += gain
    return min(scores, key=lambda hid: (-scores[hid], int(matches[hid]['completedAtUs']), hid), default=None)


def process_context(state, queue, results, credential, now):
    paths = [state / name for name in ('clocks', 'profiles')]
    for path in paths:
        path.mkdir(exist_ok=True)
    clocks, archives = Collection(paths[0]), ArchiveBudget(paths[1])
    progress = state / 'context.json'
    work = json.loads(progress.read_bytes()) if progress.exists() else {}
    matches = {mid: item['match'] for mid, item in results.items() if 'match' in item}
    leagues = {mid: row['league'] for row in queue['series'] for mid in row['maps']}
    clock_free = not cooldown_active(clocks.cache)
    profile_free = not cooldown_active(archives.cache)
    counts = Counter()

    for row in queue['series']:
        possible = row.get('possibleHistory')
        if not possible or not all(item['covered'] for item in possible.values()):
            continue
        cutoff = row['start'] * 10**6
        by_target = {mid: possible[mid]['historyIds'] for mid in row['maps']}
        donors = {hid for ids in by_target.values() for hid in ids}
        keys = {hid: 'clock-' + digest([leagues[hid], matches[hid]]) for hid in donors}
        for mid, ids in by_target.items():
            require(all(hid not in row['maps'] and matches[hid]['seriesId'] != row['series']
                        and results[hid]['serverBuild'] == results[mid]['serverBuild']
                        and matches[hid]['isPro'] is True
                        and int(matches[hid]['startedAtUs']) < int(matches[hid]['completedAtUs']) < cutoff
                        for hid in ids), 'Invalid donor selection')

        def collect(hid):
            clock, sha = clocks.receipt('stratz-' + hid, 'stratz',
                lambda: fetch_clock(hid, clocks.cache, NODE, credential, script=str(SCRIPT)),
                lambda raw: validate_clock(raw, matches[hid], leagues[hid]))
            return dict(clock=clock, sha256=sha)

        def timely():
            return {hid for hid, key in keys.items() if work.get(key, {}).get('ready')
                    and processed_before(work[key]['clock'], cutoff)}

        def covers(subset):
            return all(not gaps([matches[hid] for hid in ids if hid in subset], matches[mid])
                       for mid, ids in by_target.items())

        def version_conflict(verified):
            versions = {}
            for hid in verified:
                versions.setdefault(results[hid]['serverBuild'], set()).add(work[keys[hid]]['clock']['gameVersionId'])
            return any(len(group) > 1 for group in versions.values())

        known = timely()
        pending = {hid for hid, key in keys.items() if not work.get(key, {}).get('ready')
                   and not work.get(key, {}).get('failed')}
        if clock_free and pending and not version_conflict(known) and covers(known | pending):
            available = {hid for hid in pending if work.get(keys[hid], {}).get('retryAt', 0) <= now}
            choice = next_donor(row['maps'], by_target, matches, known, available)
            if choice:
                attempt(work, keys[choice], now, lambda: collect(choice))
                clock_free = False
                known = timely()
                if work[keys[choice]].get('ready') or work[keys[choice]].get('failed'):
                    pending.remove(choice)

        conflict = version_conflict(known)
        clocks_ok = covers(known) and not conflict
        failed = sum(bool(work.get(k, {}).get('failed')) for k in keys.values())
        late = len(donors) - len(known) - len(pending) - failed
        status = ('versionConflict' if conflict else 'verified' if clocks_ok else 'pending' if covers(known | pending)
                  else 'needsReview' if failed else 'insufficientTimelyHistory')
        row['clockCheck'] = dict(status=status, timely=len(known), late=late, failed=failed,
                                 historyIds=sorted(known), cutoffAtUs=str(cutoff))
        checks = {}
        if status in ('verified', 'pending'):
            for build in sorted(set(row['builds'].values())):
                targets = [matches[m] for m in row['maps'] if row['builds'][m] == build]
                ids = sorted({p['heroId'] for t in targets for p in t['players']})
                key = 'profile-' + digest([build, row['start'], ids])
                record = work.get(key, {})

                def profile():
                    verified = load_profile(archives, build, row['start'], ids)
                    require(verified['build'] == build and all(check_profile(verified, t) for t in targets),
                            'Incomplete hero profile')
                    write_atomic(archives.cache / (key + '.json'), canonical(verified))
                    return dict(sha256=digest(verified), heroCount=len(ids), resource=verified['resource']['sha256'],
                                catalogueRevision=verified['catalogue']['revision'])

                if profile_free and not record.get('ready') and not record.get('failed') and record.get('retryAt', 0) <= now:
                    record = attempt(work, key, now, profile)
                    profile_free = False
                checks[build] = record
        row['profileCheck'] = checks
        if status != 'verified':
            result = status
        elif any(v.get('failed') for v in checks.values()):
            result = 'profileNeedsReview'
        elif not all(v.get('ready') for v in checks.values()):
            result = 'profilePending'
        else:
            result = 'contextVerified'
        row['contextStatus'] = result
        counts[result] += 1

    write_atomic(progress, canonical(work))
    queue['contextCounts'] = dict(counts)
    queue['clocksVerified'] = bool(counts) and all(row['clockCheck']['status'] == 'verified'
                                                    for row in queue['series'] if 'clockCheck' in row)
    return {**clocks.requests, **archives.requests}
