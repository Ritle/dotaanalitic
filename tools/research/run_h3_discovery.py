"""Discover completed, previously exposed series and collect one replay per tick."""
import argparse
from collections import Counter
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from collect_h3_replay_batch import (
    Collection, TemporaryFailure, canonical, digest, fetch_opendota, fetch_replay,
    locked, provider_error, require, utc_now, verify_locator, write_atomic,
)
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header
from review_h3_ewc_clocks import coverage
from run_h3_replay_collection_queue import cooldown_active
from h3_discovery_context import process_context
from h3_discovery_admission import publish_revision

ID = re.compile(r'[1-9][0-9]{0,17}')
SLOTS = {*range(5), *range(128, 133)}
EXCLUDED_HISTORY = {'previous_study', 'peer_owned', 'unconfirmed_exposure', 'outside_mode'}
ROOT = Path(__file__).resolve().parent
JOINT_WINDOW = 'h2-january-joint-window-owner-selection-20261211.json'


def read_config(path):
    policy = json.loads(path.read_bytes())
    require(policy['format'] == 'h3-replay-discovery-v1' and 1 <= len(policy['leagues']) <= 20,
            'Invalid discovery policy')
    historical = json.loads((ROOT / 'bo3-historical-v2-policy.json').read_bytes())
    independent = json.loads((ROOT / 'player-hero-independent-policy.json').read_bytes())
    require(independent['status'] == 'prepared_not_registered', 'Recheck H2 registration before discovery')
    protected = []
    joint = ROOT / JOINT_WINDOW
    if not joint.exists():
        joint = ROOT.parents[1] / 'docs' / 'evidence' / JOINT_WINDOW
    for path, key in ((ROOT / 'player-hero-dl30-window-proposal.json', 'scope'),
                      (ROOT / 'player-hero-dl30-swiss-proposal.json', 'window'),
                      (ROOT / 'player-hero-dl31-main-event-proposal.json', 'window'),
                      (joint, 'proposedWindow')):
        window = json.loads(path.read_bytes())[key]
        protected.append((datetime.fromisoformat(window['fromInclusive']).timestamp(),
                          datetime.fromisoformat(window['untilExclusive']).timestamp()))
    for league, scope in policy['leagues'].items():
        require(ID.fullmatch(league) and league not in historical['primaryEditions']
                and type(scope['start']) is int and type(scope['end']) is int
                and 0 < scope['start'] < scope['end']
                and all(scope['end'] <= start or scope['start'] >= end for start, end in protected),
                'Edition overlaps a reserved research window')
    return policy


def fetch_bracket(league):
    url = 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=' + league + '&delay_seconds=0'
    try:
        with urlopen(Request(url, headers={'User-Agent': 'dotaanalitic-research'}), timeout=20) as response:
            require(response.status == 200 and response.geturl() == url, 'Unexpected Valve league response')
            body = response.read(4 * 1024**2 + 1)
            require(0 < len(body) <= 4 * 1024**2, 'Invalid Valve league response size')
            bracket = json.loads(body)
            return canonical(dict(fetchedAt=utc_now(), source=url, bracket=bracket))
    except HTTPError as error:
        provider_error(error.code, error.headers.get('Retry-After'))
    except (TimeoutError, ConnectionError, URLError) as error:
        raise TemporaryFailure(type(error).__name__) from error


def bracket_for(cache, league, scope, now):
    def validate(receipt):
        bracket = receipt['bracket']
        info = bracket['info']
        require(str(info['league_id']) == league and info['start_timestamp'] == scope['start']
                and info['end_timestamp'] == scope['end'] and len(bracket['series_infos']) <= 1000,
                'Valve edition or window changed')
        return receipt

    interval = 900 if now <= scope['end'] else 6 * 3600
    name = f'league-{league}-{int(now // interval)}'
    receipt = cache.receipt(name, 'valve', lambda: fetch_bracket(league), validate)
    # Keep one immutable copy of each unique bracket and rotate polling receipts.
    archive = cache.cache / 'brackets'
    archive.mkdir(exist_ok=True)
    graph = receipt[0]['bracket']
    snapshot = archive / (digest(graph) + '.json')
    if not snapshot.exists():
        write_atomic(snapshot, canonical(graph))
    for path in cache.cache.glob(f'league-{league}-*.json'):
        if path.stem != name:
            path.unlink()
    return receipt


def registry_query(sql):
    result = subprocess.run(['psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-h', '/run/postgresql',
                             '-U', 'dota-h3-collection', '-d', 'dota_registry'],
                            input=sql.encode(), capture_output=True, timeout=45, check=True)
    return result.stdout.decode().strip()


def registry_guard(series):
    request = {sid: row['maps'] for sid, row in series.items()}
    # Only ASCII hex is interpolated into the query.
    sql = f"SELECT public.h3_discovery_guard(convert_from(decode('{canonical(request).hex()}','hex'),'UTF8')::jsonb);"
    guard = json.loads(registry_query(sql))
    require(guard['revisions'] > 0 and set(guard['eligible']) <= series.keys(), 'Incomplete protection check')
    return guard


def candidates(bracket, league, scope, now):
    rows = bracket['series_infos']
    by_series = Counter(str(row['series_id']) for row in rows)
    by_map = Counter(str(mid) for row in rows for mid in row['match_ids'])
    result = {}
    for row in rows:
        sid = str(row['series_id'])
        ids = list(map(str, row['match_ids']))
        if (not ID.fullmatch(sid) or by_series[sid] != 1 or not 1 <= len(ids) <= 5
                or any(not ID.fullmatch(mid) or by_map[mid] != 1 for mid in ids)
                or not scope['start'] <= row['start_time'] < min(scope['end'], now)):
            continue
        result[sid] = dict(series=sid, league=league, maps=ids, start=row['start_time'],
                           teams=sorted([row['team_id_1'], row['team_id_2']]), seriesType=row['series_type'])
    return result


def discover(cache, policy, now, guard_fn):
    series, sources, brackets = {}, {}, {}
    for league, scope in policy['leagues'].items():
        if scope['start'] > now:
            continue
        receipt, checksum = bracket_for(cache, league, scope, now)
        brackets[league] = receipt['bracket']
        sources[league] = dict(sha256=checksum, bracketSha256=digest(receipt['bracket']), fetchedAt=receipt['fetchedAt'])
        rows = candidates(brackets[league], league, scope, now)
        require(series.keys().isdisjoint(rows), 'Series claimed by multiple editions')
        series.update(rows)
    all_ids = [mid for row in series.values() for mid in row['maps']]
    require(len(all_ids) == len(set(all_ids)), 'Map claimed by multiple editions')
    guard = guard_fn(series)
    queue = []
    skipped = Counter()
    for sid, row in series.items():
        if sid not in guard['eligible']:
            skipped['protectedOrUnexposed'] += 1
            continue
        membership = source_membership(brackets[row['league']], row['maps'], sid, check_score=True)
        if membership['status'] != 'complete_map_list':
            skipped[membership['status']] += 1
            continue
        if membership['sourceMapIds'] != row['maps']:
            skipped['mapOrderConflict'] += 1
            continue
        queue.append(row)
    # Process recent short series first, with stable order independent of the winner.
    queue.sort(key=lambda row: (len(row['maps']), -row['start'], row['series']))
    return dict(format='h3-discovery-queue-v1', checkedAt=utc_now(), policySha256=digest(policy),
                sources=sources, protection={k: v for k, v in guard.items() if k != 'eligible'},
                skipped=dict(skipped), series=queue)


def map_details(game, row, mid, scope, now):
    start, duration = game['start_time'], game['duration']
    players = [{'slot': p['player_slot'], 'heroId': p['hero_id'], 'kills': p.get('kills')} for p in game['players']]
    require(game['league']['tier'] in ('professional', 'premium') and game['lobby_type'] == 1
            and game['series_type'] == row['seriesType']
            and sorted([game['radiant_team_id'], game['dire_team_id']]) == row['teams']
            and type(start) is int and type(duration) is int and duration > 0
            and row['start'] <= start < start + duration <= min(now, scope['end'])
            and (mid != row['maps'][0] or start == row['start'])
            and len(players) == 10 and {p['slot'] for p in players} == SLOTS
            and len({p['heroId'] for p in players}) == 10
            and all(type(p['heroId']) is int and p['heroId'] > 0 and type(p['slot']) is int
                    and type(p['kills']) is int and p['kills'] >= 0 for p in players),
            'OpenDota professional map does not match the bracket')
    match = dict(matchId=mid, seriesId=row['series'], startedAtUs=str(start * 10**6),
                 completedAtUs=str((start + duration) * 10**6), isPro=True, players=players)
    return match, verify_locator(match, game, league=row['league'])


def collect_map(cache, row, mid, scope, now):
    (match, url), locator_sha = cache.receipt('opendota-' + mid, 'opendota', lambda: fetch_opendota(mid),
                                             lambda game: map_details(game, row, mid, scope, now))
    match['receiptSha256'] = locator_sha

    def verify(receipt):
        require(receipt['url'] == url, 'Replay URL mismatch')
        return captured_header(mid, match, receipt)

    header, replay_sha = cache.receipt(mid, 'valve', lambda: fetch_replay(mid, match, url), verify)
    return dict(match=match, serverBuild=header['serverBuild'], fetchedAt=header['fetchedAt'],
                headerSha256=header['headerSha256'], replaySha256=replay_sha)


def history_deferrals(state, policy, queue):
    """A pinned review may withhold targets. It never authorizes or adds any map."""
    if 'historyScreenSha256' not in policy:
        return {}
    pin = policy['historyScreenSha256']
    require(isinstance(pin, str) and re.fullmatch('[a-f0-9]{64}', pin), 'Invalid history screen pin')
    raw = (state / f'history-screen-{pin}.json').read_bytes()
    require(sha256(raw).hexdigest() == pin, 'History screen digest mismatch')
    report = json.loads(raw)
    require(report['format'] == 'h3-archive-clock-screen-v1' and report['deployable'] is False
            and report['targetOutcomesIncluded'] is False, 'Different history screen')
    decisions = report['series']
    bound = {mid for item in decisions.values() for mid in item['mapIds']}
    require(len(bound) == sum(len(item['mapIds']) for item in decisions.values()), 'Repeated screened map')
    deferred = {}
    for row in queue['series']:
        sid = row['series']
        if sid not in decisions:
            require(bound.isdisjoint(row['maps']), 'Screened map changed series')
            continue
        item = decisions[sid]
        if 'bestOf' in item:
            require(item['bestOf'] in (2, 3, 5) and {2: 3, 3: 1, 5: 2}[item['bestOf']] == row['seriesType'],
                    'Screened format changed')
        require(item['mapIds'] == row['maps'] and item['leagueId'] == row['league']
                and item['cutoffAtUs'] == str(row['start'] * 10**6), 'Screened series changed')
        status = item['status']
        require(status in EXCLUDED_HISTORY or status in (
            'already_calibrated', 'draft_gap', 'processing_gap', 'build_or_processing_gap',
            'needs_metadata', 'ready_for_replay_review'), 'Unknown history decision')
        if status != 'ready_for_replay_review':
            deferred[sid] = status
    return deferred


def summarize(queue, results, deferred=None):
    complete, counts = [], Counter()
    for row in queue['series']:
        row['builds'] = {mid: results[mid].get('serverBuild') for mid in row['maps'] if mid in results}
        maps = [results.get(mid) for mid in row['maps']]
        if any(m and m.get('failed') for m in maps):
            status = 'needsReview'
        elif not all(maps):
            status = 'pending'
        elif not all(m['serverBuild'] for m in maps):
            status = 'missingReplay'
        elif any(int(a['match']['completedAtUs']) > int(b['match']['startedAtUs']) for a, b in zip(maps, maps[1:])):
            status = 'timeConflict'
        else:
            status = 'headersVerified'
            # A missing input on a target differs from an exclusion of the series itself.
            if not deferred or deferred.get(row['series']) not in EXCLUDED_HISTORY:
                complete.extend(maps)
        if deferred and row['series'] in deferred:
            row['historyReason'] = deferred[row['series']]
            status = 'deferredHistory'
        row['status'] = status
        counts[status] += 1
    for row in queue['series']:
        if row['status'] != 'headersVerified':
            continue
        for mid in row['maps']:
            target = results[mid]
            history = [item['match'] for item in complete
                       if item['serverBuild'] == target['serverBuild']
                       and item['match']['seriesId'] != row['series']
                       and int(item['match']['completedAtUs']) < row['start'] * 10**6
                       and int(item['match']['startedAtUs']) >= int(target['match']['startedAtUs']) - 90 * 86400 * 10**6]
            row.setdefault('possibleHistory', {})[mid] = coverage(history, target['match'])
    queue.update(counts=dict(counts), admittedMaps=0, clocksVerified=False, trainingPerformed=False)


def publish_changes(state, queue):
    report = {key: value for key, value in queue.items() if key != 'checkedAt'}
    # Publish only a compact summary. Per-map receipts stay on the server.
    report['series'] = []
    for row in queue['series']:
        summary = {k: v for k, v in row.items() if k != 'possibleHistory'}
        if 'possibleHistory' in row:
            summary['possibleCoverage'] = all(item['covered'] for item in row['possibleHistory'].values())
        report['series'].append(summary)
    fingerprint = digest(report)
    marker = state / 'published.json'
    if marker.exists() and json.loads(marker.read_bytes())['fingerprint'] == fingerprint:
        return
    raw = canonical(dict(report, checkedAt=queue['checkedAt']))
    checksum = registry_query(f"BEGIN READ WRITE; SELECT public.publish_h3_discovery(decode('{raw.hex()}','hex')); COMMIT;")
    require(checksum == sha256(raw).hexdigest(), 'Registry rejected discovery report')
    write_atomic(marker, canonical(dict(fingerprint=fingerprint, sha256=checksum)))


def tick(state, policy, *, guard_fn=registry_guard, collect=collect_map, now=None, credential=None, late=False):
    now = time.time() if now is None else now
    cache = Collection(state)
    if cooldown_active(state):
        return {'status': 'cooldown'}
    queue = discover(cache, policy, now, guard_fn)
    deferred = history_deferrals(state, policy, queue)
    if 'historyScreenSha256' in policy:
        queue['historyScreenSha256'] = policy['historyScreenSha256']
    progress_path = state / 'progress.json'
    progress = json.loads(progress_path.read_bytes()) if progress_path.exists() else {}
    results, pending = {}, []
    for row in queue['series']:
        key = digest(row)
        record = progress.setdefault(key, {})
        for mid in row['maps']:
            item = record.get(mid)
            if item and (item.get('failed') or 'match' in item):
                results[mid] = item
            elif row['series'] not in deferred and (not item or item['retryAt'] <= now):
                pending.append((row, mid, record))
    if pending:
        row, mid, record = pending[0]
        try:
            result = collect(cache, row, mid, policy['leagues'][row['league']], now)
        except (ValueError, KeyError, TypeError, OSError, EOFError) as exc:
            previous = record.get(mid, {})
            attempts = previous.get('attempts', 0) + 1
            result = dict(attempts=attempts, error=type(exc).__name__, retryAt=now + 900 * attempts,
                          failed=attempts >= 3)
        record[mid] = result
        write_atomic(progress_path, canonical(progress))
        if 'match' in result or result.get('failed'):
            results[mid] = result
    summarize(queue, results, deferred)
    if credential:
        cache.requests.update(process_context(state, queue, results, credential, now))
        if late:
            publish_revision(state, queue, results)
    write_atomic(state / 'queue.json', canonical(queue))
    if not pending:
        return dict(status='context' if cache.requests else 'idle', requests=cache.requests, **queue['counts'])
    return dict(series=row['series'], mapId=mid, status=row['status'], build=result.get('serverBuild'),
                error=result.get('error'), requests=cache.requests, **queue['counts'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--state', required=True, type=Path)
    parser.add_argument('--credential', type=Path)
    parser.add_argument('--late-development', action='store_true')
    args = parser.parse_args()
    with locked(args.state):
        outcome = tick(args.state, read_config(args.config), credential=args.credential, late=args.late_development)
        if outcome['status'] != 'cooldown':
            publish_changes(args.state, json.loads((args.state / 'queue.json').read_bytes()))
        print(json.dumps(outcome))
