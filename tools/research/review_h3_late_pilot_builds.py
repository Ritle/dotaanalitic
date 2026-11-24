"""Check the three registered development pilots against replay headers, without scoring outcomes."""

import argparse
import base64
from datetime import datetime, timezone
import json
from pathlib import Path
import re
from urllib.error import HTTPError, URLError

from audit_h3_birmingham_series import LIMIT, fetch_prefix, prefix_header
from review_h3_birmingham_build import (
    HISTORY,
    archived_replay_url,
    pair_coverage,
    read_pinned,
    require,
    save,
    sha,
)

PLAN = (
    'docs/evidence/s3-04-h3-late-pair-coverage.json',
    '5d56694445744177e1d212c7421873b345237ad3b3c348201916b569bb4e576d',
)
SOURCE = Path('.tools/h3-late-pilot-replay-prefixes.json')
REPORT = Path('docs/evidence/s3-04-h3-late-pilot-builds.json')


def witness_ids(pilot):
    return pilot['earlierMatchIds'] if 'earlierMatchIds' in pilot else [pilot['earlierMatchId']]


def capture_url(url):
    attempts = []
    for endpoint in (url, url.replace('http://', 'https://', 1)):
        at = datetime.now(timezone.utc).isoformat()
        try:
            receipt = fetch_prefix(endpoint)
        except HTTPError as exc:
            if exc.code not in (401, 403) or exc.geturl() != endpoint:
                raise
            receipt = dict(status=exc.code)
        except (TimeoutError, ConnectionError, URLError) as exc:
            attempts.append(
                dict(url=endpoint, at=at, transportError=type(getattr(exc, 'reason', exc)).__name__)
            )
            continue
        attempts.append(dict(url=endpoint, at=at, httpStatus=receipt['status']))
        return dict(**receipt, attempts=attempts)
    return dict(status=None, attempts=attempts)


def capture(plan, maps):
    require(not SOURCE.exists(), 'Frozen replay bundle already exists')
    cache = Path('.tools/h3-late-pilot-header-cache')
    cache.mkdir(exist_ok=True)
    receipts = {}
    for period in reversed(plan['periods']):
        pilot = period['firstPilot']
        (event,) = [e for e in period['events'] if e['leagueId'] == pilot['leagueId']]
        for mid in pilot['requiredHeaderIds']:
            url = archived_replay_url(maps[mid], int(event['providerLeagueId']))
            path = cache / (mid + '.json')
            if not path.exists():
                receipt = capture_url(url)
                save(
                    path,
                    dict(
                        url=url,
                        discoveryReceiptSha256=maps[mid]['receiptSha256'],
                        fetchedAt=datetime.now(timezone.utc).isoformat(),
                        **receipt,
                    ),
                )
            row = json.loads(path.read_bytes())
            require(
                row['url'] == url and row['discoveryReceiptSha256'] == maps[mid]['receiptSha256'],
                'Wrong cached source',
            )
            receipts[mid] = row
    require(set(receipts) == set(plan['firstPilotHeaderIds']), 'Different requests from frozen plan')
    save(SOURCE, dict(format='h3-late-pilot-replay-prefixes-v1', planSha256=PLAN[1], receipts=receipts))


def check_series(pilot, maps, builds):
    history = witness_ids(pilot)
    targets = []
    for mid in pilot['targetMatchIds']:
        build = builds[mid]
        matching = [i for i in history if build and builds[i] == build]
        missing = [i for i in history if builds[i] is None]
        differing = [i for i in history if build and builds[i] and builds[i] != build]
        expected = pair_coverage([maps[i] for i in history], maps[mid])
        require(min(expected.values()) > 0, 'Frozen example lacks required pairs')
        counts = None
        if build is not None and (matching or not missing):
            counts = pair_coverage([maps[i] for i in matching], maps[mid])
        if counts and min(counts.values()) > 0:
            status = 'covered'
        elif build is None or missing:
            status = 'unverified_build'
        else:
            status = 'different_build'
        targets.append(
            dict(
                matchId=mid,
                serverBuild=build,
                status=status,
                matchingWitnessIds=matching,
                differentBuildWitnessIds=differing,
                missingWitnessIds=missing,
                pairsBeforeBuildCheck=expected,
                sameBuildPairs=counts,
            )
        )
    all_builds = [builds[i] for i in [*history, *pilot['targetMatchIds']]]
    known_builds = set(all_builds) - {None}
    same = len(known_builds) == 1
    if None in all_builds and len(known_builds) <= 1:
        same = None
    return dict(
        name=pilot['name'],
        seriesKey=pilot['seriesKey'],
        historicalBuilds={i: builds[i] for i in history},
        targets=targets,
        oneBuildForAllInputs=same,
        wholeSeriesCovered=all(t['status'] == 'covered' for t in targets),
    )


def run(mode):
    plan = read_pinned(*PLAN)
    require(plan['scope'] == 'exposed_development_only', 'Unexpected research scope')
    maps = {m['matchId']: m for m in read_pinned(*HISTORY)['maps']}
    if mode == 'capture':
        capture(plan, maps)
        return
    frozen = json.loads(REPORT.read_bytes()) if mode == 'verify' else None
    bundle = read_pinned(SOURCE, frozen['bundleSha256']) if frozen else json.loads(SOURCE.read_bytes())
    receipts = bundle['receipts']
    require(
        bundle['format'] == 'h3-late-pilot-replay-prefixes-v1'
        and bundle['planSha256'] == PLAN[1]
        and set(receipts) == set(plan['firstPilotHeaderIds']),
        'Unexpected replay bundle',
    )
    known = {s['matchId']: s for s in read_pinned(*plan['knownHeaders'])['samples']}
    ids = {
        i
        for p in plan['periods']
        for i in [*witness_ids(p['firstPilot']), *p['firstPilot']['targetMatchIds']]
    }
    headers = {}
    for mid in sorted(ids):
        if mid not in receipts:
            s = known[mid]
            require(s['discoveryReceiptSha256'] == maps[mid]['receiptSha256'], 'Wrong reused header')
            headers[mid] = dict(
                source='prior_audit', headerSha256=s['headerSha256'], serverBuild=s['directoryVersion']
            )
            continue
        r = receipts[mid]
        url = r['url']
        require(
            r['discoveryReceiptSha256'] == maps[mid]['receiptSha256']
            and re.fullmatch(
                r'http://replay[0-9]+\.(?:valve\.net|dota2\.com\.cn)/570/'
                + re.escape(mid)
                + r'_[0-9]+\.dem\.bz2',
                url,
            ),
            'Replay identity differs',
        )
        build, digest = None, None
        if r['status'] == 206:
            data = base64.b64decode(r['bytesBase64'], validate=True)
            require(len(data) == LIMIT and sha(data) == r['sha256'], 'Damaged replay prefix')
            decoded = prefix_header(data)
            build, digest = decoded['directoryVersion'], decoded['headerSha256']
        else:
            require(r['status'] in (None, 401, 403, 404, 410), 'Unexpected replay status')
        attempts = r.get('attempts', [dict(url=r['url'], at=r['fetchedAt'], httpStatus=r['status'])])
        expected_urls = [url, url.replace('http://', 'https://', 1)]
        require(
            1 <= len(attempts) <= 2
            and [a['url'] for a in attempts] == expected_urls[: len(attempts)]
            and all(a.get('transportError') for a in attempts[:-1])
            and attempts[-1].get('httpStatus') == r['status']
            and (r['status'] is not None or all(a.get('transportError') for a in attempts)),
            'Invalid fetch record',
        )
        headers[mid] = dict(
            source='capture',
            url=r['url'],
            httpStatus=r['status'],
            fetchedAt=r['fetchedAt'],
            attempts=attempts,
            headerSha256=digest,
            serverBuild=build,
        )
    builds = {mid: h['serverBuild'] for mid, h in headers.items()}
    periods = {p['window']: check_series(p['firstPilot'], maps, builds) for p in plan['periods']}
    report = dict(
        format='h3-late-pilot-builds-v1',
        scope=plan['scope'],
        planSha256=PLAN[1],
        historySha256=HISTORY[1],
        bundleSha256=sha(SOURCE.read_bytes()),
        knownHeaderAudit=plan['knownHeaders'],
        headers=headers,
        periods=periods,
        coveredSeries=sum(s['wholeSeriesCovered'] for s in periods.values()),
        coveredTargets=sum(t['status'] == 'covered' for s in periods.values() for t in s['targets']),
        canonicalPatch=None,
        observedBeforeTargets=False,
        trainingPerformed=False,
    )
    if frozen:
        require(report == frozen, 'Offline audit differs')
    else:
        save(REPORT, report)
    print(json.dumps(periods))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    run(parser.parse_args().mode)
