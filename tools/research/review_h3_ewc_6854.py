"""Verify the EWC build 6854 hero profile and bound the recoverable history."""
import argparse
import base64
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import digest, index, inspect_history, load_sources, PINS
from plan_h3_validation_calibration import BRACKETS
from review_h3_birmingham_1078322 import add_observations
from review_h3_dreamleague_6791 import LATEST, historical_pool, read_archived_profile, verify_client
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC
from review_h3_ewc_1118588 import BASE, REPORT as PREVIOUS
from review_h3_ewc_calibration_batch import LEAGUE, PLAN, prior_evidence
from review_h3_ewc_calibration_next import calibration_totals
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6854'
SERIES = '1118714'
TARGET = '8888776689'
CACHE = Path('.tools/h3-ewc-6854')
REPORT = Path('docs/evidence/s3-04-h3-ewc-6854.json')
PIN = (PREVIOUS, '092b63259a68f777ebda77d73db1158de08e041d0bfad207bf564efa8cc8c0f1')
TRACKER = '7d959fa19fd489103ce86da22d59bf0237290009'
DOTABUFF = 'f2857ae56f65f68ee295a51e7a162e60cb26006e'
FILES = {
    'tracker-commits.json': '2555e47068641f8087e28f75d182bf42ddd821d19b55ab7097c09618287fc138',
    'dotabuff-commits.json': '4e40c6ac95d5a733bb1ecc5c18f98b8b1179522f9730d4571349ed94a5dc7bee',
    'steam.inf': 'a3aea6cd9b0deb24576d9e6bb4a53596b41ddc4a7a7e172b6dfb4ca385326cfc',
    'dotabuff-steam.inf': 'eaafab365a647e24e946b156dac125d29cd52224aef67160654f2ec84220c280',
    'pak01_dir.txt': 'ca308354c549b475a6a218c441d690857ad34e7e8cb984e198f98747e9e4c630',
    'npc_heroes.txt': '6f3dfe887238aef9d40d958060e65636a7d55807aaa11ebb02bfb774506c12e4',
}


def history_bounds(target, options, event_ids, archive_us):
    cutoff = int(target['startedAtUs'])
    require(archive_us < cutoff, 'Archived source postdates the target')
    result = {}
    for label, lower in (('afterArchive', archive_us), ('lastDay', cutoff - 86400 * 10**6),
                         ('fullLookback', cutoff - 90 * 86400 * 10**6)):
        pool = [m for m in options if lower <= int(m['startedAtUs']) < int(m['completedAtUs']) < cutoff
                and m['seriesId'] != target['seriesId']]
        scopes = {}
        for scope, rows in (('event', [m for m in pool if m['matchId'] in event_ids]), ('corpus', pool)):
            bound = coverage(rows, target)
            ids = bound.pop('historyIds')
            scopes[scope] = dict(candidateCount=len(ids), **bound)
            if label != 'fullLookback':
                scopes[scope]['candidateIds'] = sorted(ids)
        result[label] = scopes
    return result


def review():
    previous, base, queue = (read_pinned(*pin) for pin in (PIN, BASE, PLAN))
    require(digest(PINS.read_bytes()) == queue['sourcePinsSha256'] == previous['sourcePinsSha256'],
            'H3 corpus changed')
    sources = load_sources()
    maps = index(sources['history']['maps'])
    builds, clocks, _ = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    for batch in (base, previous):
        add_observations(batch, builds, clocks)
    require(builds[TARGET] == BUILD, 'Observed build changed')
    _, before = audit_rows(sources, builds, clocks)
    baseline = calibration_totals(queue, before)
    require(baseline == previous['calibrationWholeSeries']['after'], 'Calibration count changed')

    client, profile = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                            tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    resource = verify_client((CACHE / 'dotabuff-steam.inf').read_bytes(), (CACHE / 'pak01_dir.txt').read_bytes(),
                             (CACHE / 'npc_heroes.txt').read_bytes(), build=BUILD)
    require(resource == client['resource'], 'Client resource differs across archives')
    old_heroes = sources['ewcSource']['files']['6852']['scripts/npc/npc_heroes.txt']
    client['matches6852'] = resource['sha256'] == digest(base64.b64decode(old_heroes, validate=True))
    archive_us = int(min(datetime.fromisoformat(client[k]) for k in ('steamTrackingCommitAt', 'dotabuffCommitAt'))
                     .timestamp()) * 10**6

    bracket = BRACKETS[LEAGUE]
    archive = read_pinned(bracket, queue['inputs'][bracket])
    require(str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    members = {mid for mid, m in maps.items() if m['seriesId'] == SERIES}
    membership = source_membership(archive, members, SERIES, check_score=True)
    frozen, = [g for g in base['targetSeries'] if g['valveMembership']['valveSeriesId'] == SERIES]
    require(membership == frozen['valveMembership'] and membership['status'] == 'complete_map_list',
            'Series membership changed')
    event_ids = {str(mid) for info in archive['series_infos'] for mid in info['match_ids']}
    target = maps[TARGET]
    pool = historical_pool(maps, builds, build=BUILD)
    timely, possible = inspect_history(target, pool, clocks)
    bounds = history_bounds(target, possible, event_ids, archive_us)
    current, after = audit_rows(sources, builds, clocks, verified_client_profiles={BUILD: profile})
    row = after[TARGET]
    require(row['client'] is not None and row['window'] == 'calibration', 'Target profile missing or window changed')
    return dict(format='h3-ewc-6854-review-v1', scope='exposed_development_only', client=client,
                sourcePinsSha256=queue['sourcePinsSha256'], sourceFiles=FILES,
                inputs=dict((EWC, BUILD_6788, LATEST, PLAN, (BASE[0].as_posix(), BASE[1]),
                             (PIN[0].as_posix(), PIN[1]), (bracket, queue['inputs'][bracket]))),
                earliestArchiveAtUs=str(archive_us), archiveCommitDateUsedAsSearchHint=True,
                valveMembership=membership, target=row, startedAtUs=target['startedAtUs'],
                timelyHistory=coverage(timely, target), hypotheticalHistoryBounds=bounds,
                calibrationWholeSeries=dict(before=baseline, after=calibration_totals(queue, after)),
                strictEligibleMaps=current['strictEligibleMaps'], trainingPerformed=False,
                outcomesScored=False, deployable=False, replayAndStratzRequests=0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    mode = parser.parse_args().mode
    report = review()
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published 6854 report differs')
    print(json.dumps(report['calibrationWholeSeries']))
