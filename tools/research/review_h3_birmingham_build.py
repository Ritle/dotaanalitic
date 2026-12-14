"""Verify server identity and compare archived game resources for the three registered maps."""
import argparse
import base64
import bz2
import hashlib
import json
import re
from datetime import datetime, timezone
from itertools import combinations, product
from pathlib import Path

from audit_wallachia_client_stats import read_pinned, require
from review_h3_replay_header import header

HISTORY = ('.tools/s3-04-h3-pair-history.json', 'afb07045ac57e8f9178d08b9be0dcfa8add182592c03b975cdbfed50d659360d')
PILOT = ('docs/evidence/s3-04-h3-event-patch-coverage.json', '7f17708a68e09addad002e3579c197af30ce7ae922e3cd2d420db2e47bcbb6e7')
RELEASES = ('docs/evidence/s3-04-h3-official-release-windows.json', 'e61506fe60a31250a14542a7801c7425b4bba299efb89b375744b71404761f90')
HEROES = ('docs/evidence/s3-04-hero-profile-catalogue-20261123.json', '4dbfd1fb45e925a9ce814ad9ab4d87e99cd1423d0fb0e70d9e3c50e8fb59db42')
BUILD_REV = '8b5fbe3c1d2b8404e4e0655d996f0585933bbc97'
INDEX_FILES = {
    '7.40b': ('740b', 'd8c610e74ff69c053601a6b538fb641b31d49f46d792c5fd8280fc9f5f712d90'),
    '7.40c': ('740c', '7138dba54f6d5204c61ae286dfb9017827e85816c17b03cf8a8b2442517d1ac1'),
    '7.41': ('741', 'b20427d2cbaec41b14a890bb2c84929facf5dd96dc81ea397959cb5d575a8588'),
    '6725': ('package', 'c3a25a892d544f126a350464019f26a2f28d9ef8b57878427e2a865e920f56eb'),
}
NOTES = 'patchnotes/patchnotes.vdpn_c'
BUNDLE = Path('.tools/h3-birmingham-build-sources.json')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-build.json')
CHUNK = 524288


def sha(data):
    return hashlib.sha256(data).hexdigest()


def save(path, obj):
    with path.open('x', encoding='utf8', newline='\n') as stream:
        json.dump(obj, stream, indent=2)
        stream.write('\n')


def receipt_range(text, start):
    require(text.startswith('HTTP/1.1 206 '), 'Expected a partial response')
    fields = dict(line.split(': ', 1) for line in text.lower().splitlines() if ': ' in line)
    match = re.fullmatch(r'bytes (\d+)-(\d+)/(\d+)', fields['content-range'])
    require(match and [int(v) for v in match.groups()[:2]] == [start, start+CHUNK-1]
            and int(match[3]) >= start+CHUNK and int(fields['content-length']) == CHUNK, 'Invalid replay range')
    return (fields['etag'], int(match[3]))


def archived_replay_receipt(m, league_id=19422, *, archive_root=Path('.tools')):
    mid = m['matchId']
    for path in (archive_root / f'v1-retest-collection-20261106/store/outcomes/map-{mid}.1.json',
                 archive_root / f'v1-historical-collection-20261106/store/records/map-{mid}.json'):
        if not path.exists():
            continue
        row = json.loads(path.read_bytes())
        record = row.get('record', row)
        if record is None:
            continue
        obs = record['observation']
        if obs['source']['payloadSha256'] != m['receiptSha256']:
            continue
        source, payload = obs['source'], json.loads(obs['rawBody'])
        require(source['endpoint'] == '/matches/'+mid and source['provider'] == 'opendota' and
                sha(obs['rawBody'].encode()) == source['payloadSha256'] and str(payload['match_id']) == mid and
                str(payload['series_id']) == m['seriesId'] and payload['leagueid'] == league_id,
                'Source receipt differs from registered map')
        cluster, salt = payload['cluster'], payload['replay_salt']
        require(type(cluster) is int and type(salt) is int and cluster > 0 and salt > 0, 'Invalid replay locator')
        allowed = [f'http://replay{cluster}.{domain}/570/{mid}_{salt}.dem.bz2' for domain in ('valve.net','dota2.com.cn')]
        require(payload['replay_url'] in allowed, 'Replay identity differs')
        return obs['rawBody'].encode(), payload['replay_url']
    raise ValueError('Missing pinned map receipt: '+mid)


def archived_replay_url(m, league_id=19422, *, archive_root=Path('.tools')):
    return archived_replay_receipt(m, league_id, archive_root=archive_root)[1]


def capture(maps):
    prefixes = {}
    for m in maps:
        mid = m['matchId']
        url = archived_replay_url(m)
        root = '.tools/h3-birm-'+mid
        a, b = [Path(root+suffix).read_bytes() for suffix in ('.prefix','.second')]
        receipts = [receipt_range(Path(root+suffix).read_text(), offset)
                    for suffix, offset in [('-http.txt',0),('-second.txt',CHUNK)]]
        require(len(a) == len(b) == CHUNK and receipts[0] == receipts[1], 'Replay parts differ')
        prefixes[mid] = dict(url=url, etag=receipts[0][0], fullSize=receipts[0][1], sha256=sha(a+b),
                             bytesBase64=base64.b64encode(a+b).decode(), discoveryReceiptSha256=m['receiptSha256'])
    revisions = {r['patch']:r['window']['releaseRevision'] for r in read_pinned(*RELEASES)['releases'] if r['window']}
    revisions['6725'] = BUILD_REV
    indices = {}
    for label, (name, digest) in INDEX_FILES.items():
        data = Path(f'.tools/h3-birm-{name}-index.txt').read_bytes()
        require(sha(data) == digest, 'Wrong package index')
        entries = {}
        for line in data.decode().splitlines():
            if line.startswith(('scripts/npc/',NOTES+' ')):
                match = re.fullmatch(r'(.+) CRC:([0-9a-f]+) size:(\d+)', line)
                require(match and match[1] not in entries, 'Malformed package record')
                entries[match[1]] = [match[2],int(match[3])]
        require(NOTES in entries and 'scripts/npc/items.txt' in entries, 'Incomplete index')
        indices[label] = dict(revision=revisions[label], sha256=digest, entries=entries)
    save(BUNDLE,dict(format='h3-birmingham-build-sources-v1',capturedAt=datetime.now(timezone.utc).isoformat(),
                     prefixes=prefixes, indices=indices, steamInf=Path('.tools/h3-birm-inf.txt').read_text()))


def overlap(prior, target, prior_build, target_build):
    require(prior_build and prior_build == target_build, 'Different or unknown server build')
    return pair_coverage([prior],target)


def pair_coverage(priors, target):
    def sides(m):
        return [[p['heroId'] for p in m['players'] if (p['slot'] >= 128) == dire] for dire in (False, True)]
    def allies(side):
        return {tuple(sorted(pair)) for pair in combinations(side,2)}
    observed, opponents = set(), set()
    for prior in priors:
        require(prior['seriesId'] and target['seriesId'] and prior['seriesId'] != target['seriesId'] and
                int(prior['completedAtUs']) < int(target['startedAtUs']) and
                int(prior['startedAtUs']) >= int(target['startedAtUs'])-90*86400*1000000, 'Ineligible earlier map')
        a, b = sides(prior)
        observed.update(allies(a),allies(b))
        opponents.update(product(a,b),product(b,a))
    r, d = sides(target)
    return dict(radiantAlly=len(allies(r) & observed), direAlly=len(allies(d) & observed),
                opposing=len(set(product(r,d)) & opponents))


def review(bundle, maps):
    names = {h['id']: h['name'] for h in read_pinned(*HEROES)['heroes']}
    picks = {'scripts/npc/heroes/'+names[p['heroId']]+'.txt' for m in maps for p in m['players']}
    fields = dict(line.split('=',1) for line in bundle['steamInf'].splitlines())
    require(fields['appID'] == '570' and fields['ClientVersion'] == fields['ServerVersion'] == '6725', 'Wrong steam.inf')
    headers = {}
    for m in maps:
        mid = m['matchId']
        src = bundle['prefixes'][mid]
        data = base64.b64decode(src['bytesBase64'],validate=True)
        require(len(data) == 2*CHUNK and sha(data) == src['sha256'] and
                src['discoveryReceiptSha256'] == m['receiptSha256'], 'Corrupt source')
        decoded = header(bz2.BZ2Decompressor().decompress(data,max_length=4096))
        require(decoded['directoryVersion'] == fields['ServerVersion'], 'Replay/steam.inf mismatch')
        headers[mid] = dict(**decoded,seriesId=m['seriesId'],startedAtUs=m['startedAtUs'],replay=src['url'])
    actual = bundle['indices']['6725']['entries']
    comparisons = {}
    for label in ('7.40b','7.40c','7.41'):
        other = bundle['indices'][label]['entries']
        paths = (actual.keys() | other.keys()) - {NOTES}
        require(picks <= actual.keys() and picks <= other.keys(), 'Hero file absent')
        changed = sorted(p for p in paths if actual.get(p) != other.get(p))
        comparisons[label] = dict(comparedNpcFiles=len(paths),differentNpcFiles=changed,
                                  pickedHeroFiles=len(picks),differentPickedHeroFiles=sorted(picks.intersection(changed)),
                                  samePatchNotesIndexEntry=actual[NOTES] == other[NOTES])
    return dict(format='h3-birmingham-server-build-review-v1',scope='exposed_training_series_only',
                capturedAt=bundle['capturedAt'],sourceBundleSha256=sha(BUNDLE.read_bytes()),maps=headers,
                serverVersion=fields['ServerVersion'],archiveRevision=BUILD_REV,releaseComparisons=comparisons,
                previousMatchId=maps[0]['matchId'],sameBuildPairCounts={m['matchId']:overlap(maps[0],m,
                    headers[maps[0]['matchId']]['directoryVersion'],headers[m['matchId']]['directoryVersion']) for m in maps[1:]},
                canonicalPatch=None,observedBeforeTarget=False,trainingPerformed=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode',choices=['capture','write','verify'])
    mode = parser.parse_args().mode
    event, = [e for e in read_pinned(*PILOT)['events'] if e['providerLeagueId'] == '19422']
    plan = event['firstTrainingPilot']
    rows = {m['matchId']:m for m in read_pinned(*HISTORY)['maps']}
    maps = [rows[mid] for mid in [plan['earlierMatchId'],*plan['targetMatchIds']]]
    if mode == 'capture':
        capture(maps)
    else:
        expected = json.loads(REPORT.read_bytes()) if mode == 'verify' else None
        bundle = read_pinned(BUNDLE,expected['sourceBundleSha256']) if expected else json.loads(BUNDLE.read_bytes())
        result = review(bundle,maps)
        if expected:
            require(result == expected, 'Frozen review differs')
        else:
            save(REPORT,result)
        print(json.dumps(result['sameBuildPairCounts']))
