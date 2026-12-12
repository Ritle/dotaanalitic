"""Verify hero resources and the remaining history for Wallachia 8."""
import argparse
from datetime import datetime
from itertools import combinations
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_bracket_requests import BRACKETS
from review_h3_birmingham_6747 import PREVIOUS as BIRMINGHAM
from review_h3_birmingham_1080543 import FOLLOW_UP, PRIOR
from review_h3_dreamleague_6791 import (
    BUILD_6788, EWC, LATEST, historical_pool, inspect_target, read_archived_profile,
)
from review_h3_dreamleague_two_series import record_evidence
from review_h3_ewc_calibration_batch import prior_evidence
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia8_headers import LEAGUE, REPORT as HEADERS_PATH


BUILD = '6774'
SERIES = ('1089794', '1089448')
CACHE = Path('.tools/h3-wallachia8-6774')
REPORT = Path('docs/evidence/s3-04-h3-wallachia8-6774.json')
HEADERS = (HEADERS_PATH, '35b61952fd0eaf45277071ea1558420ddbf8e9d78fdebfc2bbb996768f750b75')
TRACKER = '90f91383386526c9cb9f1d53bda26d9446cdd276'
DOTABUFF = 'b34063d33b38979eb7778b70453314614c726a2e'
FILES = {
    'tracker-commits.json': '3c77af448bf28996c02d2c60b6ca4cd63362f54441c0ea4c7e3705a0de5c0d3f',
    'dotabuff-commits.json': '4ea3cc05e13d7efe07fbb358ad95df977567d14413e44bb58bb6c8eca2b80ce8',
    'steam.inf': '7fe7074e0c75401a095602da7d95d5014c33f3479410779ac57835ddc405f5c0',
    'pak01_dir.txt': 'd461769eb438595ed7025986f45b6e0b79c8b29a9ffc8b886a4e3e3220cec1fe',
    'npc_heroes.txt': 'aab2b10f7d61555583e1619bc7b6361f1784c559cacc95953f9f0084006dec26',
}
BUILD_6773 = '6773'
TRACKER_6773 = '207983bf9a1f5f61ec9ef27d7f44f8a943a29f4a'
DOTABUFF_6773 = '4b8c7fc1b494be57ee254529143fd29391239af1'
FILES_6773 = {
    **FILES,
    'steam.inf': 'ddbf487485a8c0bd78cd87575fb07d86af43591c27f636fe171fe0ac98f78c18',
    'pak01_dir.txt': 'aaed938732a740760e59dd5f088978ee7f5d4c064e6d75a92a45048bf2f1592a',
}


def conditional_supplements(target, known, unverified):
    if coverage(known, target)['covered']:
        return []
    return [dict(matchId=match['matchId'], payloadSha256=match['receiptSha256']) for match in unverified
            if coverage([*known, match], target)['covered']]


def covering_pairs(target, known, unverified):
    return [[dict(matchId=match['matchId'], payloadSha256=match['receiptSha256']) for match in pair]
            for pair in combinations(unverified, 2) if coverage([*known, *pair], target)['covered']]


def review(build=BUILD):
    if build == BUILD_6773:
        cache, series = Path('.tools/h3-wallachia8-6773'), ('1089026',)
        files, tracker, dotabuff = FILES_6773, TRACKER_6773, DOTABUFF_6773
    else:
        require(build == BUILD, 'Unregistered Wallachia build')
        cache, series = CACHE, SERIES
        files, tracker, dotabuff = FILES, TRACKER, DOTABUFF
    previous = read_pinned(*HEADERS)
    sources = load_sources()
    require(digest(PINS.read_bytes()) == previous['sourcePinsSha256'], 'H3 corpus changed')
    builds, clocks, _ = prior_evidence(sources, EWC, BUILD_6788, LATEST, PRIOR, FOLLOW_UP, BIRMINGHAM)
    for mid, header in previous['headers'].items():
        if header['serverBuild'] is not None:
            record_evidence(builds, mid, header['serverBuild'])
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    metadata, profiles = read_archived_profile(
        sources, build=build, cache=cache, hashes=files, tracker_revision=tracker, dotabuff_revision=dotabuff)
    archive_at = int(datetime.fromisoformat(metadata['steamTrackingCommitAt']).timestamp()) * 10**6

    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    pool = historical_pool(maps, builds, build=build)
    groups = []
    for series_id in series:
        group, = [g for g in previous['targetSeries'] if json.loads(g['seriesKey'])[1] == series_id]
        mids = [row['matchId'] for row in group['targets']]
        membership = source_membership(archive, set(mids), series_id, check_score=True)
        require(len(mids) == 2 and membership == group['valveMembership']
                and membership['status'] == 'complete_map_list', 'Wallachia series changed')
        targets = []
        for mid in mids:
            target = maps[mid]
            row = inspect_target(target, pool, meta, builds, clocks, profiles, archive_at, build=build)
            dated = [maps[candidate] for candidate in row['potentialHistoryAfterArchiveCommitIds']]
            known = [maps[candidate] for candidate in row['confirmedHistoryIds']]
            unknown = [match for match in dated if match['matchId'] not in builds]
            row['postArchiveUpperBound'] = coverage(dated, target)
            row['knownBuildUpperBound'] = coverage(known, target)
            row['conditionalSupplementsAfterArchiveCommit'] = conditional_supplements(target, known, unknown)
            if build == BUILD_6773:
                # Check pairs only where the complete candidate pool covers the target.
                row['conditionalSupplementPairsAfterArchiveCommit'] = (
                    covering_pairs(target, known, unknown)
                    if row['postArchiveUpperBound']['covered'] and not row['knownBuildUpperBound']['covered']
                    and not row['conditionalSupplementsAfterArchiveCommit'] else []
                )
            targets.append(row)
        groups.append(dict(seriesKey=group['seriesKey'], valveMembership=membership, targets=targets))

    require(not any(row['timelyHistory']['covered'] for group in groups for row in group['targets']),
            'Recalculate training coverage')
    return dict(format=f'h3-wallachia8-{build}-review-v1', scope='exposed_development_only', client=metadata,
                inputs={**previous['inputs'], str(HEADERS[0]): HEADERS[1], valve['file']: valve['sha256']},
                sourcePinsSha256=previous['sourcePinsSha256'], sourceFiles=files,
                archiveCommitDateUsedAsSearchHint=True, targetSeries=groups,
                trainingWholeSeries=previous['trainingWholeSeries']['after'], trainingPerformed=False,
                outcomesScored=False, deployable=False, replayAndStratzRequests=0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    parser.add_argument('--build', choices=(BUILD, BUILD_6773), default=BUILD)
    args = parser.parse_args()
    report = REPORT.with_name(f's3-04-h3-wallachia8-{args.build}.json')
    result = review(args.build)
    if args.mode == 'write':
        save(report, result)
    else:
        require(result == json.loads(report.read_bytes()), 'Published Wallachia report differs')
    print(json.dumps(result['trainingWholeSeries']))
