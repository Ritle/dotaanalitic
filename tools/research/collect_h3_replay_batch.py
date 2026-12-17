"""Collect sources for one digest-approved H3 development batch."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from audit_h3_expansion import differences, index, inspect_history
from plan_h3_dreamleague25_profile_gaps import possible_history, profile_gap_context
from plan_h3_series_requests import request_set
from plan_h3_wallachia7_history import joint_request
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_6725_follow_up import training_events
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague25_6332 import (
    BUILD, CLIENT, DOTABUFF, FILES, LEAGUE, TRACKER, clock_scope, stratz_version,
)
from review_h3_dreamleague25_952377 import BASELINE, REPORT as LATEST
from review_h3_dreamleague25_profiles import archive_time
from review_h3_dreamleague_6791 import historical_pool, read_archived_profile
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import capture_url, captured_header, read_pinned, require


BASELINES = {
    '952582': (BASELINE,),
    '952377': (BASELINE, (LATEST, '2f08c684070207b12c7b3f17c165412241cf432a9e8eb2afed3ef2ef694423fc')),
}
MAX_ATTEMPTS = 3
MAX_INLINE_WAIT = 8
TRANSIENT = {408, 425, 429, 500, 502, 503, 504}
CLOCK_SCRIPT = 'tools/research/capture-h3-ewc-clocks.mjs'
FROZEN_LOCATORS = Path('.tools/h3-replay-locators')
COLLECTION_FORMAT = 'h3-training-collection-v1'
REPORT_FORMAT = 'h3-training-collection-report-v1'


class TemporaryFailure(Exception):
    def __init__(self, detail, retry_after=None):
        super().__init__(detail)
        self.retry_after = retry_after


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode()


def digest(value):
    return sha256(canonical(value)).hexdigest()


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def write_atomic(path, data):
    with TemporaryDirectory(prefix='.h3-', dir=path.parent) as directory:
        staged = Path(directory) / 'receipt'
        staged.write_bytes(data)
        staged.replace(path)


@contextmanager
def locked(cache):
    # Keep one advisory lock per batch. The OS releases it when an interrupted run exits.
    with (cache / '.collection.lock').open('a+b') as handle:
        try:
            if os.name == 'nt':
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise ValueError(f'Could not lock batch cache: {cache}') from error
        yield


def provider_error(status, retry_after=None):
    if status in TRANSIENT:
        # A rate-limit response with no usable deadline pauses the provider for a minute.
        delay = (retry_after or '60') if status == 429 else retry_after
        raise TemporaryFailure(f'HTTP {status}', delay)
    raise ValueError(f'HTTP {status}')


def retry_deadline(value):
    if value is not None:
        if value.isascii() and value.isdecimal():
            return time.time() + int(value)
        try:
            deadline = parsedate_to_datetime(value)
            if deadline.tzinfo is not None:
                return deadline.timestamp()
        except (ValueError, TypeError, OverflowError):
            pass
        return time.time() + 60
    return None


class Collection:
    def __init__(self, cache, *, offline=False):
        self.cache = cache
        self.offline = offline
        self.requests = {}

    def receipt(self, name, provider, fetch, validate):
        path = self.cache / (name + '.json')
        if path.exists():
            raw = path.read_bytes()
            return validate(json.loads(raw)), sha256(raw).hexdigest()
        require(not self.offline, f'Offline cache miss: {name}')
        cooldown = self.cache / f'.{provider}-retry-after'
        for attempt in range(1, MAX_ATTEMPTS + 1):
            if cooldown.exists():
                delay = float(cooldown.read_text(encoding='ascii')) - time.time()
                require(delay <= MAX_INLINE_WAIT, f'{provider} cooldown active until {cooldown.read_text()} UTC epoch')
                if delay > 0:
                    time.sleep(delay)
                cooldown.unlink()
            self.requests[provider] = self.requests.get(provider, 0) + 1
            try:
                raw = fetch()
                break
            except TemporaryFailure as error:
                deadline = retry_deadline(error.retry_after)
                if deadline is not None and deadline > time.time():
                    write_atomic(cooldown, str(deadline).encode('ascii'))
                if attempt == MAX_ATTEMPTS or (deadline is not None and deadline - time.time() > MAX_INLINE_WAIT):
                    raise ValueError(f'{provider} {name}: {error}') from error
                if deadline is None:
                    time.sleep(attempt)
        checked = validate(json.loads(raw))
        write_atomic(path, raw)
        return checked, sha256(raw).hexdigest()


def fetch_opendota(mid):
    url = f'https://api.opendota.com/api/matches/{mid}'
    try:
        with urlopen(Request(url, headers={'User-Agent': 'dotaanalitic-research'}), timeout=20) as response:
            require(response.geturl() == url and response.status == 200, 'Unexpected OpenDota response')
            raw = response.read(2 * 1024**2 + 1)
            require(0 < len(raw) <= 2 * 1024**2, 'Invalid OpenDota response size')
            return raw
    except HTTPError as error:
        provider_error(error.code, error.headers.get('Retry-After'))
    except (TimeoutError, ConnectionError, URLError) as error:
        raise TemporaryFailure(type(error).__name__) from error


def fetch_replay(mid, match, url):
    try:
        response = capture_url(url)
    except HTTPError as error:
        provider_error(error.code, error.headers.get('Retry-After'))
    if response['status'] is None:
        raise TemporaryFailure('replay transport unavailable')
    return canonical(dict(url=url, fetchedAt=utc_now(), discoveryReceiptSha256=match['receiptSha256'], **response))


def fetch_clock(mid, cache, node, env_file, *, script=CLOCK_SCRIPT):
    with TemporaryDirectory(prefix='.stratz-', dir=cache) as directory:
        command = [node, *([f'--env-file={env_file}'] if env_file else []),
                   script, directory, '--history-map', mid]
        try:
            completed = subprocess.run(command, timeout=30, check=False, capture_output=True)
        except subprocess.TimeoutExpired as error:
            raise TemporaryFailure('STRATZ request timed out') from error
        path = Path(directory) / f'stratz-{mid}.json'
        require(path.is_file(), f'STRATZ collector exited {completed.returncode} before writing its receipt')
        raw = path.read_bytes()
        receipt = json.loads(raw)
        if receipt.get('error'):
            if receipt['error'] in {'TimeoutError', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN',
                                    'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'}:
                raise TemporaryFailure(receipt['error'])
            raise ValueError(f'STRATZ transport failure for {mid}')
        if receipt['status'] != 200:
            provider_error(receipt['status'], receipt.get('retryAfter'))
        require(completed.returncode == 0, f'STRATZ response failed validation for {mid}')
        return raw


def verified_donor(membership, row, series_id):
    source_key = json.dumps(['opendota', row['seriesId']], separators=(',', ':'))
    source = membership.get(source_key, {})
    return (row['seriesId'] != series_id and source.get('status') == 'complete_map_list'
            and row['matchId'] in source['sourceMapIds'])


def jointly_supported_group(group, maps, state, builds, clocks, archive_at):
    targets = sorted((maps[mid] for mid in group['pending']),
                     key=lambda row: (int(row['startedAtUs']), row['matchId']))
    earliest = targets[0]
    meta = index(state['sources']['meta'])
    event = meta[earliest['matchId']]['leagueId']
    membership = state['membership']
    pool = [row for row in historical_pool(maps, builds, build=BUILD)
            if row['isPro'] is True and meta[row['matchId']]['leagueId'] == event
            and int(row['startedAtUs']) >= archive_at
            and verified_donor(membership, row, earliest['seriesId'])]
    known, possible = possible_history(earliest, pool, clocks, builds, BUILD)
    known_ids = sorted(row['matchId'] for row in known)
    _, selected = joint_request(
        targets, known, [row for row in possible if row['matchId'] not in known_ids],
        request_cost=lambda rows: len(request_set([], [row['matchId'] for row in rows], builds, clocks)))
    require(selected is not None, 'No joint history with verified series covers the pending maps')
    return dict(group, historyToVerify={mid: selected for mid in group['pending']},
                verifiedHistory={mid: known_ids for mid in group['pending']})


def history_ids(group):
    return sorted({mid for witness in group['historyToVerify'].values()
                   for mid in ([witness] if isinstance(witness, str) else witness)}
                  | {mid for ids in group['verifiedHistory'].values() for mid in ids})


def prepare(series_id, after):
    if after in ('952663', '1061873', '1078602', '1078668', '951274', '1065857', '1065959'):
        from prepare_h3_training_collection import prepare_training
        return prepare_training(series_id, after)
    state, builds, clocks, profiles, *_ = profile_gap_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    for pin in BASELINES[after]:
        previous = read_pinned(*pin)
        require(previous['sourcePinsSha256'] == state['sourcePinsSha256'], 'Source set changed')
        add_observations(previous, builds, clocks)
    client, profile = read_archived_profile(
        sources, build=BUILD, cache=CLIENT, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(previous['profile'] == {**client, 'heroes': len(profile)}, 'Archived profile differs')
    profiles[BUILD] = profile
    audit, rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    totals = training_whole_series(state, rows)
    require(totals == previous['trainingWholeSeries']['after'], 'Prior coverage differs')
    event, = [e for e in training_events(state, rows, builds, clocks, profiles) if e['providerLeagueId'] == LEAGUE]
    key = json.dumps(['opendota', series_id], separators=(',', ':'))
    groups = [group for batch in event['batches'] if batch['buildHypothesis'] == BUILD
              for group in batch['batch'] if group['series'] == key]
    require(len(groups) == 1, 'Series is absent from the pinned 6332 training request plan')
    group, = groups
    archive_at = archive_time(max(client['steamTrackingCommitAt'], client['dotabuffCommitAt']))
    require(set(state['membership'][key]['sourceMapIds']) == set(group['targets'])
            and all(rows[mid]['window'] == 'train' and archive_at < int(maps[mid]['startedAtUs'])
                    for mid in group['targets']), 'Unexpected target series, window or archive date')
    donors = history_ids(group)
    if any(not verified_donor(state['membership'], maps[mid], series_id) for mid in donors):
        group = jointly_supported_group(group, maps, state, builds, clocks, archive_at)
        donors = history_ids(group)
    requests = request_set(group['pending'], donors, builds, clocks)
    plan = dict(format='h3-dreamleague25-collection-v1', inputs=dict(
        (path.as_posix(), fingerprint) for path, fingerprint in BASELINES[after]),
        sourcePinsSha256=state['sourcePinsSha256'], window='train', leagueId=LEAGUE,
        seriesId=series_id, build=BUILD, group={k: group[k] for k in ('targets', 'pending', 'historyToVerify',
                                                                         'verifiedHistory')},
        donors=donors, headerIds=sorted(mid for kind, mid in requests if kind == 'header'),
        possibleClockIds=sorted(mid for kind, mid in requests if kind == 'clock'))
    return plan, maps, builds, clocks, profile


def collect(plan, maps, builds, clocks, profile, collection, *, node='node', env_file=None):
    build = plan.get('build', BUILD)
    league = plan.get('leagueId', LEAGUE)
    frozen = plan.get('frozenLocators', {})
    evidence = {}
    for mid in plan['headerIds']:
        match = maps[mid]
        if mid in frozen:
            locator_sha = frozen[mid]
            payload = read_pinned(FROZEN_LOCATORS / f'opendota-{mid}.json', locator_sha)
            url = verify_locator(match, payload, league=league)
        else:
            url, locator_sha = collection.receipt(
                'opendota-' + mid, 'opendota', lambda: fetch_opendota(mid),
                lambda payload: verify_locator(match, payload, league=league))

        def verify_header(receipt):
            require(receipt['url'] == url, 'Replay locator differs')
            return captured_header(mid, match, receipt)

        header, header_sha = collection.receipt(
            mid, 'valve', lambda: fetch_replay(mid, match, url), verify_header)
        builds[mid] = header['serverBuild']
        evidence[mid] = dict(opendotaSha256=locator_sha, replaySha256=header_sha, build=header['serverBuild'])

    targets = [maps[mid] for mid in plan['group']['pending']]
    donors = [maps[mid] for mid in plan['donors']]
    cutoff = plan.get('historyCutoffAtUs')
    needed = clock_scope(targets, donors, builds, clocks, build=build)
    require(set(needed) <= set(plan['possibleClockIds']), 'Unplanned STRATZ request')
    version = (plan.get('providerGameVersionId') or stratz_version()) if needed else None
    for mid in needed:
        clock, fingerprint = collection.receipt(
            'stratz-' + mid, 'stratz', lambda: fetch_clock(mid, collection.cache, node, env_file),
            lambda receipt: clock_row(maps[mid], receipt, True, league=int(league), version=version))
        clocks[mid] = {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')}
        evidence.setdefault(mid, {})['stratzSha256'] = fingerprint

    same = [row for row in donors if builds.get(row['matchId']) == build
            and (cutoff is None or
                 (row['matchId'] in clocks and processed_before(clocks[row['matchId']], int(cutoff))))]
    readiness = []
    for target in targets:
        mid = target['matchId']
        sides = [[player['heroId'] for player in target['players'] if (player['slot'] >= 128) == dire]
                 for dire in (False, True)]
        timely, _ = inspect_history(target, same, clocks)
        verified = builds.get(mid) == build
        readiness.append(dict(matchId=mid, build=builds.get(mid),
                              profile=differences(profile, sides) if verified else None,
                              history=coverage(timely if verified else [], target)))
    report_format = REPORT_FORMAT if plan.get('format') == COLLECTION_FORMAT else 'h3-dreamleague25-collection-report-v1'
    return dict(format=report_format, planSha256=digest(plan),
                ready=all(row['profile'] is not None and row['history']['covered'] for row in readiness),
                evidence=evidence, targets=readiness, activated=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('plan', 'collect'))
    parser.add_argument('--series', required=True)
    parser.add_argument('--after', choices=(*BASELINES, '952663', '1061873', '1078602', '1078668', '951274',
                                            '1065857', '1065959'), default='952377')
    parser.add_argument('--plan-sha256')
    parser.add_argument('--cache-directory', type=Path)
    parser.add_argument('--offline', action='store_true')
    parser.add_argument('--env-file', type=Path)
    parser.add_argument('--node', default='node')
    args = parser.parse_args()
    require(re.fullmatch(r'[1-9][0-9]{0,18}', args.series), 'Invalid series identifier')
    plan, maps, builds, clocks, profile = prepare(args.series, args.after)
    fingerprint = digest(plan)
    if args.mode == 'plan':
        return {'planSha256': fingerprint, 'plan': plan}
    require(args.plan_sha256 == fingerprint, f'Plan approval required: {fingerprint}')
    cache = args.cache_directory or Path(f'.tools/h3-dreamleague25-{args.series}')
    cache.mkdir(parents=True, exist_ok=True)
    with locked(cache):
        collection = Collection(cache, offline=args.offline)
        report = collect(plan, maps, builds, clocks, profile, collection, node=args.node, env_file=args.env_file)
        path = cache / f'collection-{fingerprint}.json'
        raw = canonical(report)
        if path.exists():
            require(path.read_bytes() == raw, 'Existing collection report differs')
        else:
            write_atomic(path, raw)
        return {'report': path.as_posix(), 'ready': report['ready'], 'providerAttempts': collection.requests}


if __name__ == '__main__':
    try:
        print(json.dumps(main()))
    except (OSError, ValueError) as error:
        raise SystemExit(str(error)) from None
