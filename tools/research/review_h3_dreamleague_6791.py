"""Verify the client resources and earlier history for DreamLeague 29 series 1099328."""
import argparse
from datetime import datetime
import json
from pathlib import Path
import re
import zlib

from audit_h3_expansion import PINS, differences, digest, index, inspect_history, load_sources
from audit_h3_training_profiles import client_profiles
from plan_h3_validation_calibration import BRACKETS
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC
from review_h3_ewc_calibration_batch import PLAN, VALIDATION, prior_evidence
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6791'
SERIES = '1099328'
MAPS = ('8817062805', '8817145578')
CACHE = Path('.tools/h3-dreamleague-6791')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-6791.json')
LATEST = ('docs/evidence/s3-04-h3-dreamleague-6789-batch.json',
          '7c820d7d0f3684aa77b61991c53600db8fa5657847a6239a985c4cdc4d6d4359')
TRACKER = 'd4eb78b051bcf6f96a9beae5e9ee64630225a31b'
DOTABUFF = 'f955c49905fa4c6d05992546ecec9916ba60333f'
RESOURCE = 'scripts/npc/npc_heroes.txt'
FILES = {
    'tracker-commits.json': '33e10c5e9b36a31fad8ca855cc17be3882589f84c3d1228633562fc8567ea209',
    'dotabuff-commits.json': 'b3985f4c654cadf23bece0146049c1078e1ea7bd642b83af878b871c7c1a14d1',
    'steam.inf': 'a5af455068c317d28c815450ecdd3fbda62e380dcf353d992bec1f9a39bee2b5',
    'pak01_dir.txt': '4ee15939d089e43f28edd0280864a3b89598d6751473ec255912fa445699d0ed',
    'npc_heroes.txt': 'b052c9681a7ee3d943d6d38f916076b1f5b9d1ed7716fb053f5377dd66d585dd',
}
SLOTS = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]


def verify_client(steam_inf, package_index, heroes, *, build=BUILD):
    fields = dict(line.split('=', 1) for line in steam_inf.decode('utf-8-sig').splitlines() if line)
    require(fields.get('appID') == '570' and fields.get('ClientVersion') == fields.get('ServerVersion') == build,
            'Wrong client or server build')
    matches = re.findall(rf'^{re.escape(RESOURCE)} CRC:([0-9a-fA-F]+) size:([0-9]+)\s*$',
                         package_index.decode('utf-8-sig'), re.MULTILINE)
    require(len(matches) == 1, 'Expected one hero resource in the package index')
    crc, size = matches[0]
    require(zlib.crc32(heroes) == int(crc, 16) and len(heroes) == int(size), 'Hero resource differs from index')
    return dict(size=len(heroes), crc32=f'{zlib.crc32(heroes):08x}', sha256=digest(heroes))


def read_archived_profile(sources, *, build, cache, hashes, tracker_revision, dotabuff_revision, logs_cache=None):
    files = {
        name: ((logs_cache if logs_cache is not None and name in ('tracker-commits.json', 'dotabuff-commits.json')
                else cache) / name).read_bytes()
        for name in hashes
    }
    require({name: digest(raw) for name, raw in files.items()} == hashes, 'Archived source digest differs')
    tracker, = [r for r in json.loads(files['tracker-commits.json']) if r['sha'] == tracker_revision]
    dotabuff, = [r for r in json.loads(files['dotabuff-commits.json']) if r['sha'] == dotabuff_revision]
    require(tracker['commit']['message'].startswith(f'{build} |') and dotabuff['commit']['message'] == f'Client {build}',
            'Archived revision differs')
    heroes = files['npc_heroes.txt']
    resource = verify_client(files['steam.inf'], files['pak01_dir.txt'], heroes, build=build)
    names = {hero['name']: hero['id'] for key, table in sources.items()
             if key.startswith('cat-') for hero in table.values()}
    return dict(build=build, resource=resource,
                steamTrackingRevision=tracker_revision, dotabuffRevision=dotabuff_revision,
                steamTrackingCommitAt=tracker['commit']['committer']['date'],
                dotabuffCommitAt=dotabuff['commit']['committer']['date']), client_profiles(heroes.decode('utf-8-sig'), names)


def historical_pool(maps, builds, *, build=BUILD):
    return [match for match in maps.values() if builds.get(match['matchId'], build) == build
            and sorted(p['slot'] for p in match['players']) == SLOTS
            and len({p['heroId'] for p in match['players']}) == 10
            and all(type(p['kills']) is int and p['kills'] >= 0 for p in match['players'])]


def inspect_target(target, pool, meta, builds, clocks, profiles, archive_at, *, build=BUILD):
    cutoff = int(target['startedAtUs'])
    require(archive_at < cutoff and builds[target['matchId']] == build, 'Unexpected target build or archive date')
    players = sorted(target['players'], key=lambda p: p['slot'])
    require([p['slot'] for p in players] == SLOTS and len({p['heroId'] for p in players}) == 10, 'Invalid target draft')
    sides = [[p['heroId'] for p in five] for five in (players[:5], players[5:])]
    profile = differences(profiles, sides)
    require(profile is not None, 'Hero profile incomplete')
    _, possible = inspect_history(target, pool, clocks)
    confirmed = [match for match in possible if builds.get(match['matchId']) == build]
    timely, _ = inspect_history(target, confirmed, clocks)
    league = meta[target['matchId']]['leagueId']
    same_event = [match for match in possible if meta[match['matchId']]['leagueId'] == league]
    after_archive = [match for match in possible if int(match['startedAtUs']) >= archive_at]
    optimistic = coverage(same_event, target)
    return dict(matchId=target['matchId'], cutoffAtUs=target['startedAtUs'], profileRadiantMinusDire=profile,
                confirmedHistoryIds=[m['matchId'] for m in confirmed], timelyHistory=coverage(timely, target),
                sameEventUpperBound=dict(maps=len(same_event), pairs=optimistic['pairs'], covered=optimistic['covered']),
                fullArchiveUpperBound=dict(maps=len(possible), pairs=coverage(possible, target)['pairs']),
                potentialHistoryAfterArchiveCommitIds=[m['matchId'] for m in after_archive])


def review():
    sources = load_sources()
    latest = read_pinned(*LATEST)
    queue = read_pinned(*PLAN)
    require(digest(PINS.read_bytes()) == latest['sourcePinsSha256'] == queue['sourcePinsSha256'], 'H3 corpus changed')
    builds, clocks, _ = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    metadata, profiles = read_archived_profile(
        sources, build=BUILD, cache=CACHE, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    metadata['matches6790'] = metadata['resource']['sha256'] == digest(sources['6790'])
    archive_at = int(datetime.fromisoformat(metadata['steamTrackingCommitAt']).timestamp()) * 10**6
    bracket = BRACKETS['19696']
    bracket_sha = queue['inputs'][bracket]
    archive = read_pinned(bracket, bracket_sha)
    require(archive['info']['league_id'] == 19696, 'Wrong league')
    membership = source_membership(archive, set(MAPS), SERIES, check_score=True)
    frozen, = [group for group in read_pinned(*VALIDATION)['targetSeries'] if group['valveMembership']['valveSeriesId'] == SERIES]
    require(membership == frozen['valveMembership'] and membership['status'] == 'complete_map_list', 'Series membership changed')
    pool = historical_pool(maps, builds)
    targets = [inspect_target(maps[mid], pool, meta, builds, clocks, profiles, archive_at) for mid in MAPS]
    require(not any(target['timelyHistory']['covered'] for target in targets), 'Recalculate validation coverage')
    return dict(format='h3-dreamleague-6791-review-v1', scope='exposed_development_only', client=metadata,
                inputs=dict((PLAN, VALIDATION, EWC, BUILD_6788, LATEST, (bracket, bracket_sha))),
                sourcePinsSha256=latest['sourcePinsSha256'], sourceFiles=FILES,
                archiveCommitDateUsedAsSearchHint=True, valveMembership=membership, targets=targets,
                validationWholeSeries=latest['validationWholeSeries']['after'], trainingPerformed=False,
                outcomesScored=False, deployable=False, replayAndStratzRequests=0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    mode = parser.parse_args().mode
    report = review()
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published DreamLeague 6791 report differs')
    print(json.dumps(report['validationWholeSeries']))
