"""Verify BLAST Slam VI build 6694 and the timing of the crucial history map."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from plan_h3_receipt_recovery import recovery_state
from review_h3_birmingham_1078322 import add_observations
from review_h3_blast6_headers import BIRMINGHAM, BRACKETS, FOLLOW_UP, LEAGUE, PRIOR, WALLACHIA
from review_h3_blast6_headers import REPORT as HEADERS_PATH
from review_h3_dreamleague_6791 import historical_pool, inspect_target, read_archived_profile
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save
from review_h3_wallachia8_6774 import covering_pairs


BUILD = '6694'
TARGET = '8676333293'
DONOR = '8675934481'
CACHE = Path('.tools/h3-blast6-6694')
REPORT = Path('docs/evidence/s3-04-h3-blast6-6694.json')
HEADERS = (HEADERS_PATH, 'd89f9a0ed52b5a42a785675017b7188dd6078547d80b8376087b303a0fe691c4')
TRACKER = 'dc5b918bc7631b9bd75dfa440ac0239ad37ec143'
DOTABUFF = '9a1c5fed2f54a2dbad9efd0d7ee6faed76bd8c38'
FILES = {
    'tracker-commits.json': '226c45045cca508c65d952d64d272b9c4467389d4d2ff92693d658d24758bbed',
    'dotabuff-commits.json': '55779311beda3e339237fc9ace2780d2708900d4e50f451e1f843921991d079e',
    'steam.inf': 'b0bb48a3bf7980323fa629ade605c6e996dfba91cf344a2d95ac982c6a8d71de',
    'pak01_dir.txt': '7452d25c8b30c6044bc39aa2c03117e131e06ad29d818a3add44f13169d22368',
    'npc_heroes.txt': '2cdaa0a34b39d05be14b0dd1c2f4a84cce6e56185f2045d33b77a14b07bfdd53',
}
NEW_RECEIPT = (CACHE / f'opendota-{DONOR}.json',
               'e5b9da4f4657125001d246b9150fb28301862caa8c29091dfe2c69d3a6ba6422')


def verify_locator(match, payload, *, league=LEAGUE):
    mid = match['matchId']
    start = payload['start_time']
    require(match['isPro'] is True and str(payload['match_id']) == mid
            and str(payload['series_id']) == match['seriesId'] and str(payload['leagueid']) == league
            and start * 10**6 == int(match['startedAtUs'])
            and (start + payload['duration']) * 10**6 == int(match['completedAtUs']), 'Locator identity differs')
    expected = sorted((p['slot'], p['heroId'], p['kills']) for p in match['players'])
    observed = sorted((p['player_slot'], p['hero_id'], p['kills']) for p in payload['players'])
    require(len(expected) == 10 and observed == expected, 'Locator player projection differs')
    cluster, salt = payload['cluster'], payload['replay_salt']
    require(type(cluster) is int and cluster > 0 and type(salt) is int and salt > 0, 'Invalid replay locator')
    url = payload['replay_url']
    require(url in {f'http://replay{cluster}.{domain}/570/{mid}_{salt}.dem.bz2'
                    for domain in ('valve.net', 'dota2.com.cn')}, 'Replay locator differs')
    return url


def review():
    previous = read_pinned(*HEADERS)
    state = recovery_state(Path('.tools'))
    require(state['sourcePinsSha256'] == previous['sourcePinsSha256'], 'H3 corpus changed')
    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    target, donor = maps[TARGET], maps[DONOR]
    builds, clocks = state['builds'], state['clocks']
    for pin in (PRIOR, FOLLOW_UP, BIRMINGHAM, WALLACHIA, HEADERS):
        add_observations({'historicalClocks': {}, **read_pinned(*pin)}, builds, clocks)
    client, profiles = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                             tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    archive_at = int(datetime.fromisoformat(client['steamTrackingCommitAt']).timestamp()) * 10**6
    pool = historical_pool(maps, builds, build=BUILD)
    before = inspect_target(target, pool, meta, builds, clocks, profiles, archive_at, build=BUILD)
    candidates = [maps[mid] for mid in before['potentialHistoryAfterArchiveCommitIds']]
    upper = coverage(candidates, target)
    require(upper['covered'] and DONOR in upper['historyIds'] and DONOR not in builds, 'History plan changed')

    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    key = json.dumps(['opendota', target['seriesId']], separators=(',', ':'))
    group, = [g for g in previous['targetSeries'] if g['seriesKey'] == key]
    confirmed = {}
    for match in [target, *candidates]:
        mid = match['matchId']
        membership = source_membership(archive, {mid}, match['seriesId'], check_score=True)
        if membership['status'] == 'complete_map_list':
            confirmed[mid] = membership
    require(confirmed[TARGET] == group['valveMembership'] and DONOR in confirmed, 'Valve membership differs')

    url = verify_locator(donor, read_pinned(*NEW_RECEIPT))
    records = {name: (CACHE / f'{name}.json').read_bytes() for name in (DONOR, f'stratz-{DONOR}')}
    replay = json.loads(records[DONOR])
    require(replay['url'] == url, 'Replay differs from verified locator')
    header = captured_header(DONOR, dict(donor, receiptSha256=NEW_RECEIPT[1]), replay)
    require(header['serverBuild'] == BUILD, 'History uses another build')
    clock = clock_row(donor, json.loads(records[f'stratz-{DONOR}']), True, league=int(LEAGUE), version=183)
    clock_fields = {key: clock[key] for key in ('parsedDateTime', 'statsDateTime')}
    require(not processed_before(clock_fields, int(target['startedAtUs'])), 'Recalculate timely coverage')
    clocks[DONOR] = clock_fields
    builds[DONOR] = BUILD
    after = inspect_target(target, pool, meta, builds, clocks, profiles, archive_at, build=BUILD)
    remaining = [maps[mid] for mid in after['potentialHistoryAfterArchiveCommitIds']]
    require(not after['timelyHistory']['covered'], 'Recalculate training coverage')

    return dict(format='h3-blast6-6694-review-v1', scope='exposed_development_only', client=client,
                inputs={**previous['inputs'], str(HEADERS[0]): HEADERS[1], str(NEW_RECEIPT[0]): NEW_RECEIPT[1]},
                sourcePinsSha256=state['sourcePinsSha256'], sourceFiles=FILES,
                receiptSha256={name: digest(raw) for name, raw in records.items()},
                archiveCommitDateUsedAsSearchHint=True, target=after, internalLeagueId=meta[TARGET]['leagueId'],
                valveLeagueId=LEAGUE, verifiedValveMembership=confirmed,
                postArchiveUpperBoundBeforeClock=upper, postArchiveUpperBoundAfterClock=coverage(remaining, target),
                twoMapSupplementsBeforeClock=covering_pairs(target, [], candidates),
                reviewedHistory=dict(matchId=DONOR, originalProjectionSha256=donor['receiptSha256'],
                                     locatorPayloadSha256=NEW_RECEIPT[1], serverBuild=header['serverBuild'],
                                     replayHeaderSha256=header['headerSha256'], historicalClock=clock,
                                     processedBeforeTarget=False),
                trainingWholeSeries=previous['trainingWholeSeries']['after'],
                trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    mode = parser.parse_args().mode
    result = review()
    if mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published BLAST 6694 report differs')
    print(json.dumps(result['trainingWholeSeries']))
