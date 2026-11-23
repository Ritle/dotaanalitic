"""Verify one bounded Wallachia replay per archived revision (offline, Python 3.14+)."""
import argparse
import base64
from collections import Counter
from compression.zstd import ZstdDecompressor
import hashlib
import json
from pathlib import Path
import re

from review_h3_replay_header import BUNDLE, BUNDLE_SHA, PILOT, REPORT as FIRST_REPORT, header, read_pinned, require

SOURCES = '.tools/h3-wallachia-replay-revision-sources.json'
SOURCES_SHA = 'bcea4bd5e4022de37cd4d9e8102c8edfda86c97bdd99474a478fc45cf806094c'
PILOT_SHA = '1a162239505fbb55302c479f41142d88816fbc07524a26b89d006d55883aa5a8'
FIRST_REPORT_SHA = 'b19eff779ef325b4f43e259376f01abe738a5066d23c3df6e0d6409f09bd76bd'
REPORT = Path('docs/evidence/s3-04-h3-wallachia-replay-revisions.json')


def representatives(maps):
    first = {}
    for m in sorted(maps, key=lambda row: (row['startedAt'], int(row['matchId']))):
        first.setdefault(m['clientRevision'], m)
    return first


def build_index(files):
    index = {}
    for item in files:
        fields = dict(line.split('=', 1) for line in item['steamInf'].splitlines())
        directory = fields['ServerVersion']
        require(fields['appID'] == '570' and directory == fields['ClientVersion'] and
                item['message'].startswith(directory + ' |') and directory not in index,
                'Ambiguous client/server archive')
        ids = re.findall(r'https://steamdb\.info/patchnotes/(\d+)/', item['message'])
        require(len(ids) == 1 and re.fullmatch(r'[a-f0-9]{40}', item['revision']), 'Missing Steam build receipt')
        index[directory] = {'steamBuildId': int(ids[0]), 'trackerRevision': item['revision']}
    return index


def inspect(sample, discovery_sha):
    mid = sample['matchId']
    require(mid.isdecimal() and re.fullmatch(r'http://replay\d+\.valve\.net/570/' + mid + r'_\d+\.dem\.bz2',
            sample['source']) and sample['discoveryReceiptSha256'] == discovery_sha, 'Replay discovery mismatch')
    prefix = base64.b64decode(sample['bytesBase64'], validate=True)
    require(sample['responseStatus'] == 206 and sample['range'] == 'bytes=0-524287' and
            len(prefix) == 524288 <= sample['reportedObjectBytes'] and prefix.startswith(bytes.fromhex('28b52ffd'))
            and hashlib.sha256(prefix).hexdigest() == sample['sha256'], 'Unexpected replay range or bytes')
    return header(ZstdDecompressor().decompress(prefix, max_length=4096))


def review():
    sources = read_pinned(SOURCES, SOURCES_SHA)
    pilot = read_pinned(PILOT, PILOT_SHA)
    discovery = read_pinned(FIRST_REPORT, FIRST_REPORT_SHA)['discoveryReceipts']
    samples = [read_pinned(BUNDLE, BUNDLE_SHA), *sources['samples']]
    by_id = {sample['matchId']: sample for sample in samples}
    first = representatives(pilot['maps'])
    require(len(by_id) == len(samples) and set(by_id) == {m['matchId'] for m in first.values()},
            'Expected exactly the first map of each revision')
    index = build_index(sources['clientFiles'])
    event = sources['event']
    require(event['appid'] == 570 and event['event_name'] == '7.41f Gameplay Patch' and
            event['build_id'] > 0, 'Unexpected Valve event')
    release = [v for v, entry in index.items() if entry['steamBuildId'] == event['build_id']]
    require(len(release) == 1, 'Expected one archived version for the announced build')
    rows = []
    for rev in pilot['revisions']:
        m = first[rev['revision']]
        mid = m['matchId']
        decoded = inspect(by_id[mid], discovery[mid])
        version = decoded['directoryVersion']
        build = index.get(version, {})
        rows.append({k: m[k] for k in ('matchId', 'seriesId', 'startedAt', 'clientRevision')} |
                    {'archiveLabel': rev['name'], 'mapsInArchiveGroup': rev['maps'], **decoded,
                     'directoryAgreesWithArchive': rev['name'] == 'Client ' + version,
                     'steamBuildId': build.get('steamBuildId'), 'trackerRevision': build.get('trackerRevision'),
                     'canonicalBalancePatch': '7.41f' if version == release[0] else None,
                     'prefixSha256': by_id[mid]['sha256'], 'discoveryReceiptSha256': discovery[mid]})
    series = Counter(m['seriesId'] for m in pilot['maps'])
    inspected = Counter(m['seriesId'] for m in rows)
    confirmed = Counter(m['seriesId'] for m in rows if m['canonicalBalancePatch'])
    return {'format': 'h3-wallachia-replay-revisions-v1',
            'inputs': {'fivePrefixesAndReleaseSources': SOURCES_SHA, 'firstPrefix': BUNDLE_SHA,
                       'pilot': PILOT_SHA, 'discoveryReport': FIRST_REPORT_SHA},
            'selection': 'first_by_utc_start_then_numeric_map_id_per_archive_revision',
            'steamRelease': {'source': sources['steamPostUrl'], **event, 'archiveServerVersion': release[0],
                             **index[release[0]]},
            'coverage': {'pilotMaps': len(pilot['maps']), 'pilotSeries': len(series), 'inspectedMaps': len(rows),
                         'representedSeries': len(inspected), 'fullyInspectedSeries': sum(inspected[s] == series[s] for s in series),
                         'matchingDirectories': sum(row['directoryAgreesWithArchive'] for row in rows),
                         'patchConfirmedMaps': sum(confirmed.values()),
                         'patchConfirmedWholeSeries': sum(confirmed[s] == series[s] for s in series)},
            'observedBeforeMap': False, 'samples': rows}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    args = parser.parse_args()
    report = review()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            json.dump(report, out, indent=2)
            out.write('\n')
    else:
        require(json.loads(REPORT.read_bytes()) == report, 'Replay revision report differs')
    print(json.dumps(report['coverage']))
