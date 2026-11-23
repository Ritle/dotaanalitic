"""Inspect a bounded Source 2 replay prefix from the exposed Wallachia pilot (Python 3.14+)."""
import argparse
import base64
from compression.zstd import ZstdDecompressor
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import urlparse

from audit_wallachia_client_stats import read_pinned, require

BUNDLE = '.tools/h3-wallachia-first-replay-prefix.json'
BUNDLE_SHA = '84112051a36964e5cdf2c60fe560b190557d3676220bb7e79003b49f6fcf1a9c'
PILOT = 'docs/evidence/s3-04-h3-wallachia-full-client.json'
REPORT = Path('docs/evidence/s3-04-h3-pair-replay-header.json')


def varint(data, at):
    value = 0
    for shift in range(0, 64, 7):
        require(at < len(data), 'Incomplete varint')
        byte = data[at]
        at += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, at
    raise ValueError('Overlong varint')


def header(data):
    require(data.startswith(b'PBDEMS2\0') and len(data) >= 16, 'Unexpected demo container')
    command, offset = varint(data, 16)
    require(command == 1, 'Expected uncompressed DEM_FileHeader')
    _, offset = varint(data, offset)
    size, offset = varint(data, offset)
    require(0 < size <= len(data) - offset, 'Truncated header')
    body = data[offset:offset + size]
    fields, i = {}, 0
    while i < len(body):
        tag, i = varint(body, i)
        number, wire = tag >> 3, tag & 7
        require(number > 0 and number not in fields, 'Invalid or duplicate header field')
        if wire == 0:
            fields[number], i = varint(body, i)
        elif wire == 2:
            n, i = varint(body, i)
            require(n <= len(body) - i, 'Truncated field')
            fields[number], i = body[i:i+n], i+n
        else:
            raise ValueError('Unexpected header wire type')
    require(fields.get(1) == b'PBDEMS2\0' and isinstance(fields.get(6), bytes), 'Missing demo metadata')
    directory = fields[6].decode('utf8')
    version = re.search(r'(?:^|/)dota_v([0-9]+)/dota/?$', directory)
    require(version and all(type(fields.get(n)) is int for n in (2, 13)), 'Missing expected version fields')
    return {'headerSha256': hashlib.sha256(body).hexdigest(), 'patchVersionField': fields[2],
            'buildNumField': fields[13], 'gameDirectory': directory, 'directoryVersion': version[1]}


def run(mode):
    bundle = read_pinned(BUNDLE, BUNDLE_SHA)
    pilot = read_pinned(PILOT, '1a162239505fbb55302c479f41142d88816fbc07524a26b89d006d55883aa5a8')
    prefix = base64.b64decode(bundle['bytesBase64'], validate=True)
    require(len(prefix) == 524288 and hashlib.sha256(prefix).hexdigest() == bundle['sha256'] and
            prefix.startswith(bytes.fromhex('28b52ffd')), 'Corrupt Zstandard prefix')
    decoded = header(ZstdDecompressor().decompress(prefix, max_length=4096))
    sample = min(pilot['maps'], key=lambda r: (r['startedAt'], int(r['matchId'])))
    require(sample['matchId'] == bundle['matchId'], 'Unexpected sample')
    revision = next(r for r in pilot['revisions'] if r['revision'] == sample['clientRevision'])
    result = {'format': 'h3-wallachia-replay-header-review-v1', 'matchId': sample['matchId'],
              'prefixBundleSha256': BUNDLE_SHA, 'prefixSha256': bundle['sha256'], **decoded,
              'archiveRevision': revision['revision'], 'archiveLabel': revision['name'],
              'directoryAgreesWithArchive': 'Client ' + decoded['directoryVersion'] == revision['name'],
              'canonicalBalancePatch': None, 'matchIdBasis': 'archived_map_response_replay_url',
              'observedBeforeMap': False}
    if mode == 'header':
        return result
    receipts = {}
    for m in pilot['maps']:
        mid = m['matchId']
        path = Path(f'.tools/v1-historical-collection-20261106/store/records/map-{mid}.json')
        obs = json.loads(path.read_bytes())['observation']
        raw = obs['rawBody']
        sha = hashlib.sha256(raw.encode()).hexdigest()
        body = json.loads(raw)
        require(sha == obs['source']['payloadSha256'] and str(body['match_id']) == mid and
                obs['source']['endpoint'] == '/matches/' + mid, 'Archive map mismatch')
        url = urlparse(body['replay_url'])
        require(url.hostname == f"replay{body['cluster']}.valve.net" and
                url.path == f"/570/{mid}_{body['replay_salt']}.dem.bz2", 'Unbound replay URL')
        receipts[mid] = sha
        if mid == sample['matchId']:
            require(bundle['source'] == body['replay_url'] and bundle['discoveryReceiptSha256'] == sha,
                    'Sample URL differs from saved source')
    result.update(archivedReplayUrls=len(receipts), prefixesInspected=1, discoveryReceipts=receipts)
    if mode == 'verify':
        require(json.loads(REPORT.read_bytes()) == result, 'Replay review differs')
    else:
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            json.dump(result, out, indent=2)
            out.write('\n')
    return {k: v for k, v in result.items() if k != 'discoveryReceipts'}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['header', 'write', 'verify'])
    print(json.dumps(run(parser.parse_args().mode)))
