"""Measure same-build coverage of the remaining frozen Birmingham training pilots."""
import argparse
import base64
import bz2
from compression.zstd import ZstdDecompressor
import json
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from review_h3_birmingham_build import HISTORY, PILOT, archived_replay_url, overlap, read_pinned, require, save, sha
from review_h3_replay_header import header

FIRST = ('docs/evidence/s3-04-h3-birmingham-build.json', '237f163669c20594238f5d8c0455dff0d9178a34330e702db40e02604bf596b3')
BUNDLE = Path('.tools/h3-birmingham-series-prefixes.json')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-series.json')
LIMIT = 1024 * 1024


def plans():
    command = ['node', '--experimental-strip-types', 'tools/research/audit-h3-event-patches.mts', 'pilots', '19422']
    pilots = json.loads(subprocess.check_output(command))
    event, = [e for e in read_pinned(*PILOT)['events'] if e['providerLeagueId'] == '19422']
    require(len(pilots) == event['trainingSeriesWithCommonWitness'] == 5 and
            pilots[0] == event['firstTrainingPilot'], 'Training ledger changed')
    return pilots


def prefix_header(data):
    if data.startswith(b'BZh'):
        decoder = bz2.BZ2Decompressor()
    else:
        require(data.startswith(bytes.fromhex('28b52ffd')), 'Unknown replay compression')
        decoder = ZstdDecompressor()
    return header(decoder.decompress(data,max_length=4096))


def fetch_prefix(url):
    request = Request(url, headers={'Range': f'bytes=0-{LIMIT-1}', 'Accept-Encoding':'identity'})
    try:
        with urlopen(request, timeout=30) as response:
            require(response.geturl() == url and response.status == 206, 'Expected an exact replay range response')
            content_range = response.headers.get('Content-Range','')
            size = re.fullmatch(r'bytes 0-1048575/(\d+)', content_range)
            require(size and int(size[1]) >= LIMIT and response.headers.get('ETag'), 'Invalid range or entity')
            data = response.read(LIMIT+1)
            require(len(data) == LIMIT, 'Truncated or oversized replay prefix')
            prefix_header(data)
            return dict(status=206,contentRange=content_range,etag=response.headers['ETag'],
                        sha256=sha(data),bytesBase64=base64.b64encode(data).decode())
    except HTTPError as exc:
        if exc.code not in (404,410) or exc.geturl() != url:
            raise
        return dict(status=exc.code)


def capture(ids, maps):
    require(not BUNDLE.exists(), 'Source bundle already exists')
    cached = Path('.tools/h3-birmingham-series-cache')
    cached.mkdir(exist_ok=True)
    receipts = {}
    for mid in ids:
        url = archived_replay_url(maps[mid])
        path = cached / f'{mid}.json'
        if not path.exists():
            result = fetch_prefix(url)
            save(path,dict(url=url,discoveryReceiptSha256=maps[mid]['receiptSha256'],
                           fetchedAt=datetime.now(timezone.utc).isoformat(),**result))
        row = json.loads(path.read_bytes())
        require(row['url'] == url and row['discoveryReceiptSha256'] == maps[mid]['receiptSha256'], 'Wrong cache entry')
        receipts[mid] = row
    save(BUNDLE,dict(format='h3-birmingham-series-prefixes-v1',receipts=receipts))


def review_series(plan, maps, builds):
    witness = plan['earlierMatchId']
    targets = []
    for mid in plan['targetMatchIds']:
        prior_build, build = builds[witness], builds[mid]
        counts = None
        if prior_build is None or build is None:
            status = 'missing_replay'
        elif build != prior_build:
            status = 'different_build'
        else:
            counts = overlap(maps[witness],maps[mid],prior_build,build)
            require(min(counts.values()) > 0, 'Frozen draft pair coverage differs')
            status = 'covered'
        targets.append(dict(matchId=mid,serverBuild=build,status=status,pairs=counts))
    return dict(seriesKey=plan['seriesKey'],earlierMatchId=witness,earlierBuild=builds[witness],
                targets=targets,wholeSeriesCovered=all(t['status']=='covered' for t in targets))


def run(mode):
    pilots = plans()
    maps = {m['matchId']:m for m in read_pinned(*HISTORY)['maps']}
    first = read_pinned(*FIRST)
    builds = {mid:m['directoryVersion'] for mid,m in first['maps'].items()}
    ids = sorted({mid for p in pilots for mid in [p['earlierMatchId'],*p['targetMatchIds']]} - builds.keys())
    if mode == 'capture':
        capture(ids,maps)
        return
    frozen = json.loads(REPORT.read_bytes()) if mode == 'verify' else None
    bundle = read_pinned(BUNDLE,frozen['bundleSha256']) if frozen else json.loads(BUNDLE.read_bytes())
    require(bundle['format'] == 'h3-birmingham-series-prefixes-v1' and set(bundle['receipts']) == set(ids),
            'Replay bundle differs from exposed series')
    for mid,row in bundle['receipts'].items():
        require(row['discoveryReceiptSha256'] == maps[mid]['receiptSha256'] and
                re.fullmatch(r'http://replay\d+\.valve\.net/570/'+mid+r'_\d+\.dem\.bz2',row['url']),
                'Replay receipt identity changed')
        if row['status'] in (404,410):
            builds[mid] = None
            continue
        data = base64.b64decode(row['bytesBase64'],validate=True)
        require(row['status'] == 206 and sha(data) == row['sha256'] and len(data) == LIMIT,'Corrupt replay prefix')
        builds[mid] = prefix_header(data)['directoryVersion']
    series = [review_series(plan,maps,builds) for plan in pilots]
    require({t['matchId']:t['pairs'] for t in series[0]['targets']} == first['sameBuildPairCounts'],
            'Pilot reproduction failed')
    def summary(rows):
        targets = [t for s in rows for t in s['targets']]
        return dict(series=len(rows),wholeSeriesCovered=sum(s['wholeSeriesCovered'] for s in rows),
                    maps=len(targets),**{status:sum(t['status']==status for t in targets)
                                         for status in ('covered','missing_replay','different_build')})
    report = dict(format='h3-birmingham-series-coverage-v1',scope='exposed_training_series_only',
                  selectionSha256=PILOT[1],firstPilotSha256=FIRST[1],historySha256=HISTORY[1],
                  bundleSha256=sha(BUNDLE.read_bytes()),newReplayIds=ids,
                  observedAt=max(r['fetchedAt'] for r in bundle['receipts'].values()),
                  newSeries=summary(series[1:]),allSeries=summary(series),series=series,
                  canonicalPatch=None,observedBeforeTargets=False,trainingPerformed=False)
    if frozen:
        require(frozen == report,'Frozen series review differs')
    else:
        save(REPORT,report)
    print(json.dumps(report['newSeries']))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode',choices=('capture','write','verify'))
    run(parser.parse_args().mode)
