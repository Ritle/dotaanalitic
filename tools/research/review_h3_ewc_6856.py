"""Verify the client resources and earlier history for EWC 2026 series 1118894."""
import argparse
import base64
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_validation_calibration import BRACKETS
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC
from review_h3_dreamleague_6791 import LATEST, historical_pool, inspect_target, read_archived_profile
from review_h3_ewc_calibration_batch import PLAN, VALIDATION, prior_evidence
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6856'
LEAGUE = '19785'
SERIES = '1118894'
MAPS = ('8889615310', '8889699098')
CACHE = Path('.tools/h3-ewc-6856')
REPORT = Path('docs/evidence/s3-04-h3-ewc-6856.json')
TRACKER = 'b01b5af09da91a3c44b4160898e0b8f234d4b61f'
DOTABUFF = '610dc446689a526084fd00e0dfc9cd80be5eeaad'
FILES = {
    'tracker-commits.json': '1b98bfe4c5caa0c1dff70af8827922b97e65fc62d8491f27c3118352db911ad6',
    'dotabuff-commits.json': '6024f610bfd5e2aef4ec138ba1952e3e8e38f5f85d0f3a9e99382d4f202779cc',
    'steam.inf': '609f9f80422eadaac7d20e1acacb6fbe904dc10fef6305b5d04f0b776cd6f376',
    'pak01_dir.txt': 'd953c8e59c7f6cdb326d07dc10d5a1ad9a6488aae10d2d5b86528de556ab2135',
    'npc_heroes.txt': '6f3dfe887238aef9d40d958060e65636a7d55807aaa11ebb02bfb774506c12e4',
}


def review():
    sources = load_sources()
    ewc = read_pinned(*EWC)
    queue = read_pinned(*PLAN)
    require(digest(PINS.read_bytes()) == ewc['sourcePinsSha256'] == queue['sourcePinsSha256'], 'H3 corpus changed')
    builds, clocks, _ = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    metadata, profiles = read_archived_profile(
        sources, build=BUILD, cache=CACHE, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    old_heroes = sources['ewcSource']['files']['6852']['scripts/npc/npc_heroes.txt']
    metadata['matches6852'] = metadata['resource']['sha256'] == digest(base64.b64decode(old_heroes, validate=True))
    archive_at = int(datetime.fromisoformat(metadata['steamTrackingCommitAt']).timestamp()) * 10**6

    bracket = BRACKETS[LEAGUE]
    bracket_sha = queue['inputs'][bracket]
    archive = read_pinned(bracket, bracket_sha)
    require(str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    membership = source_membership(archive, set(MAPS), SERIES, check_score=True)
    frozen, = [group for group in ewc['targetSeries'] if group['valveMembership']['valveSeriesId'] == SERIES]
    require(membership == frozen['valveMembership'] and membership['status'] == 'complete_map_list', 'Series membership changed')

    pool = historical_pool(maps, builds, build=BUILD)
    targets = []
    for mid in MAPS:
        target = inspect_target(maps[mid], pool, meta, builds, clocks, profiles, archive_at, build=BUILD)
        candidates = [maps[candidate] for candidate in target['potentialHistoryAfterArchiveCommitIds']]
        target['postArchiveUpperBound'] = coverage(candidates, maps[mid])
        targets.append(target)
    require(not any(target['timelyHistory']['covered'] for target in targets), 'Recalculate calibration coverage')
    return dict(format='h3-ewc-6856-review-v1', scope='exposed_development_only', client=metadata,
                inputs=dict((PLAN, VALIDATION, EWC, BUILD_6788, LATEST, (bracket, bracket_sha))),
                sourcePinsSha256=ewc['sourcePinsSha256'], sourceFiles=FILES,
                archiveCommitDateUsedAsSearchHint=True, valveMembership=membership, targets=targets,
                calibrationWholeSeries=ewc['calibrationWholeSeries']['after'], trainingPerformed=False,
                outcomesScored=False, deployable=False, replayAndStratzRequests=0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    mode = parser.parse_args().mode
    report = review()
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published EWC 6856 report differs')
    print(json.dumps(report['calibrationWholeSeries']))
