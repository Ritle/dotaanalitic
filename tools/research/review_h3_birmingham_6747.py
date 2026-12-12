"""Verify build 6747 hero resources and the earlier history for Birmingham 1080543."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_bracket_requests import BRACKETS
from review_h3_birmingham_1080543 import FOLLOW_UP, PRIOR, REPORT as SERIES_REPORT, SERIES
from review_h3_birmingham_6725_batch import LEAGUE
from review_h3_dreamleague_6791 import (
    BUILD_6788, EWC, LATEST, historical_pool, inspect_target, read_archived_profile,
)
from review_h3_ewc_calibration_batch import prior_evidence
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6747'
MAPS = ('8749290937', '8749401157', '8749533801', '8749655300')
CACHE = Path('.tools/h3-birmingham-6747')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-6747.json')
PREVIOUS = (SERIES_REPORT, 'e8a52d897777b1fd750b141503b580c403fbe0ae24c8347f511e3738abdddb18')
TRACKER = '12b0715fb3e46853d10afff0dfa637dd708b6f90'
DOTABUFF = '99ed2a8b94d97bb3c5cc176c72ef39b23d0010f8'
FILES = {
    'tracker-commits.json': '003c458eac934a015f01f9761c363cad4ce4bb129b529ebbce22d73e510fde71',
    'dotabuff-commits.json': 'aa47c0a170d387388deabf80a25df6e59859edf43ca844af47883c51d3308706',
    'steam.inf': '7fa6050b53d83c03cef5f052cd4482727cf2ff066e017b0c18dc9049d3b99638',
    'pak01_dir.txt': 'f9a0abf5977c6eb13770cb042e52fa52229794d73f7c284a22cdb94444234f6b',
    'npc_heroes.txt': 'c91da895f0cc301ca3986a4ce8cc149606d26484b5d9d5a996fd1e7940797e9b',
}


def review():
    previous = read_pinned(*PREVIOUS)
    sources = load_sources()
    require(digest(PINS.read_bytes()) == previous['sourcePinsSha256'], 'H3 corpus changed')
    builds, clocks, _ = prior_evidence(sources, EWC, BUILD_6788, LATEST, PRIOR, FOLLOW_UP, PREVIOUS)
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    metadata, profiles = read_archived_profile(
        sources, build=BUILD, cache=CACHE, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    archive_at = int(datetime.fromisoformat(metadata['steamTrackingCommitAt']).timestamp()) * 10**6

    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    group, = previous['targetSeries']
    membership = source_membership(archive, set(MAPS), json.loads(SERIES)[1], check_score=True)
    require(group['seriesKey'] == SERIES and membership == group['valveMembership']
            and membership['status'] == 'complete_map_list', 'Birmingham series changed')

    pool = historical_pool(maps, builds, build=BUILD)
    targets = []
    for mid in MAPS:
        target = inspect_target(maps[mid], pool, meta, builds, clocks, profiles, archive_at, build=BUILD)
        candidates = [maps[candidate] for candidate in target['potentialHistoryAfterArchiveCommitIds']]
        target['postArchiveUpperBound'] = coverage(candidates, maps[mid])
        targets.append(target)
    require(not any(target['timelyHistory']['covered'] for target in targets), 'Recalculate training coverage')
    return dict(format='h3-birmingham-6747-review-v1', scope='exposed_development_only', client=metadata,
                inputs={**previous['inputs'], str(PREVIOUS[0]): PREVIOUS[1], valve['file']: valve['sha256']},
                sourcePinsSha256=previous['sourcePinsSha256'], sourceFiles=FILES,
                archiveCommitDateUsedAsSearchHint=True, valveMembership=membership, targets=targets,
                trainingWholeSeries=previous['trainingWholeSeries']['after'], trainingPerformed=False,
                outcomesScored=False, deployable=False, replayAndStratzRequests=0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    mode = parser.parse_args().mode
    report = review()
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published Birmingham 6747 report differs')
    print(json.dumps(report['trainingWholeSeries']))
