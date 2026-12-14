"""Verify the frozen DreamLeague 28 client archive for build 6709."""

import json
from pathlib import Path

from review_h3_dreamleague25_6332 import VERSION_CATALOGUE
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_late_pilot_builds import read_pinned, require, sha


BUILD = '6709'
CACHE = Path('.tools/h3-dreamleague28-6709')
TRACKER = '993b9af11a52cbc56eb243684019ffb505de4727'
DOTABUFF = 'c04d0accb935d78335611b3657d5a9604f6a9dcb'
NEXT_TRACKER = 'fd44546c78a59fd6da10708808a082f765eef05e'
FILES = {
    'tracker-commits.json': 'bee8f420a8e7158c9ec80eb3eba19e3cd359bbb5f7b690e4b15e3d5009cad576',
    'dotabuff-commits.json': '7e79f2897ed97bb840ab135c0a72385aea6f97cbc32ab75ea4e1c2f990b268c6',
    'steam.inf': 'cbfab0c8f083df555b22d9211b4bb0d322720d8cffc48b6d750c56ebbd7a4835',
    'pak01_dir.txt': '3f7c34cdc1b6f732c8a06c0c1645f5aa4554b325608ac533cdcac0a3b02eb936',
    'npc_heroes.txt': '2cdaa0a34b39d05be14b0dd1c2f4a84cce6e56185f2045d33b77a14b07bfdd53',
}
PINS = tuple((CACHE / filename, digest) for filename, digest in FILES.items())


def load_profile(sources):
    client, profile = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                            tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    following, = [row['commit'] for row in read_pinned(CACHE / 'tracker-commits.json', FILES['tracker-commits.json'])
                  if row['sha'] == NEXT_TRACKER]
    require(following['message'].startswith('6710 |'), 'Unexpected neighboring build')
    return {**client, 'requestSearchWindow': {
        'startAt': max(client['steamTrackingCommitAt'], client['dotabuffCommitAt']),
        'endAt': following['committer']['date'],
    }}, profile


def provider_version_at(timestamp_us):
    receipt = read_pinned(*VERSION_CATALOGUE)['catalog']
    require(sha(receipt['body'].encode()) == receipt['sha256'], 'STRATZ version catalogue digest differs')
    catalogue = json.loads(receipt['body'])['data']['constants']['gameVersions']
    effective = max((row for row in catalogue if row['asOfDateTime'] * 10**6 <= timestamp_us),
                    key=lambda row: row['asOfDateTime'])
    require(effective['id'] == 183 and effective['name'] == '7.40c', 'Unexpected STRATZ request version')
    return effective['id']
