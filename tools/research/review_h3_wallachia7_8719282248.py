"""Verify the Wallachia 7 candidate history receipt against the series cutoff."""
import argparse
from datetime import datetime, timezone
from itertools import combinations
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_blast6_6694 import verify_locator
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require


ROOT = Path(__file__).resolve().parents[2]
QUEUE = (
    ROOT / 'docs/evidence/s3-04-h3-training-follow-up-after-1088795.json',
    'c5ddd5fc7c570e66f7b622a94a94408c95b409d002ca34615ee5373cb61417db',
)
DONOR = '8719282248'
SOURCE_SERIES = '1071797'
TARGET_SERIES = '1072323'
TARGETS = ('8721243604', '8721340466', '8721437198')
LEAGUE = 19435
BRACKET_SHA = 'effd9ca2c5d9336b12fb819fde78333043685a20007c5b412d68b51fe2556892'
OPENDOTA_SHA = 'd92a3da833e0b52eeecfde7cf5a557072c37b6ca5609a04ca9254efd3ec62b23'
REPLAY_SHA = 'd9341864bbdb906287e0353343d636ab615f64708a1f3bc25a2e6d66c14b539b'
STRATZ_SHA = 'ae743ad5b2c30222f98cebf3964cfa7d13e5ea5d5912b3995b95f69beee5948b'


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def pairs(match, dire):
    heroes = sorted(p['heroId'] for p in match['players'] if (p['slot'] >= 128) == dire)
    return set(combinations(heroes, 2))


def build(receipts, archive_root):
    queue = read_pinned(*QUEUE)
    require(queue['trainingWholeSeries'] == {'maps': 183, 'wholeSeries': 87} and queue['strictEligibleMaps'] == 0
            and queue['sourcePinsSha256'] == digest(PINS.read_bytes()), 'Wrong training revision or source corpus')
    queued, = [row for row in queue['exact']['partlyCovered'] if row['seriesId'] == TARGET_SERIES]
    require(queued['targetIds'] == list(TARGETS) and queued['build'] == '6719', 'Different target list or build')
    maps = index(load_sources()['history']['maps'])
    target_maps = [maps[mid] for mid in TARGETS]
    cutoff = min(int(row['startedAtUs']) for row in target_maps)
    require(cutoff == int(queued['cutoffAtUs']) and all(row['isPro'] is True for row in target_maps),
            'Target cutoff or scope differs')
    archive = read_pinned(archive_root / 'h3-gqueue-brackets/19435.json', BRACKET_SHA)
    require(archive['info']['league_id'] == LEAGUE, 'Wrong league bracket')
    target_membership = source_membership(archive, set(TARGETS), TARGET_SERIES, check_score=True)
    source_membership_check = source_membership(archive, {'8719206511', DONOR}, SOURCE_SERIES, check_score=True)
    require(target_membership['status'] == source_membership_check['status'] == 'complete_map_list',
            'Incomplete Valve series')
    historical = maps[DONOR]
    require(historical['seriesId'] == SOURCE_SERIES and int(historical['completedAtUs']) < cutoff
            and historical['receiptSha256'] == OPENDOTA_SHA, 'Source map identity or timing differs')
    missing = [row for row in historical['players'] if row['kills'] is None]
    require([(row['slot'], row['heroId']) for row in missing] == [(3, 51)], 'Different incomplete stat projection')
    raw, url = archived_replay_receipt(historical, LEAGUE, archive_root=archive_root)
    require(digest(raw) == OPENDOTA_SHA, 'OpenDota raw response differs')
    od = json.loads(raw)
    source_player, = [p for p in od['players'] if p['player_slot'] == 3]
    require(source_player['hero_id'] == 51 and type(source_player['kills']) is int
            and source_player['kills'] == 1, 'OpenDota does not corroborate the missing stat')
    projection = {**historical, 'players': [
        {**row, 'kills': source_player['kills']} if row['slot'] == 3 else row for row in historical['players']
    ]}
    require(verify_locator(projection, od, league=str(LEAGUE)) == url, 'OpenDota locator or draft differs')
    replay = read_pinned(receipts / f'replay-{DONOR}.json', REPLAY_SHA)
    header = captured_header(DONOR, historical, replay)
    require(header['url'] == url and header['serverBuild'] == queued['build'], 'Different replay build or locator')
    clock = clock_row(projection, read_pinned(receipts / f'stratz-{DONOR}.json', STRATZ_SHA),
                      True, league=LEAGUE, version=183)
    ready_at = max(clock['parsedDateTime'], clock['statsDateTime'])
    require(not processed_before(clock, cutoff) and ready_at * 10**6 > cutoff, 'Reconsider source timing')
    target = target_maps[1]
    wanted = sorted(pairs(target, True) & (pairs(projection, False) | pairs(projection, True)))
    require(wanted == [(26, 129)], 'Expected Dire pair differs')
    verified = [coverage([maps[mid] for mid in row['historyIds']], target)
                for target, row in zip(target_maps, queued['allVerifiedLeagues'], strict=True)]
    require(verified == queued['allVerifiedLeagues'] and [r['covered'] for r in verified] == [True, False, True],
            'Prior coverage differs')
    return dict(format='h3-wallachia7-8719282248-source-review-v1', scope='previously_exposed_train_only',
                queueSha256=QUEUE[1], trainingWholeSeries=queue['trainingWholeSeries'], strictEligibleMaps=0,
                targetSeries=target_membership, firstMapCutoffAt=utc(cutoff // 10**6),
                targetCoverage={mid: row for mid, row in zip(TARGETS, verified, strict=True)},
                missingTarget=TARGETS[1], matchingDirePairs=wanted, sourceMapId=DONOR,
                sourceSeries=source_membership_check, sourceBuild=header['serverBuild'],
                corroboratedStat={'slot': 3, 'heroId': 51, 'previousKills': None, 'opendotaKills': 1, 'stratzKills': 1},
                sourceParsedAt=utc(clock['parsedDateTime']), sourceStatsAt=utc(clock['statsDateTime']),
                receiptFetchedAt=clock['fetchedAt'], secondsAfterCutoff=ready_at - cutoff // 10**6,
                evidenceSha256={'valveBracket': BRACKET_SHA, 'opendota': OPENDOTA_SHA, 'valveReplay': REPLAY_SHA,
                                'stratz': STRATZ_SHA}, decision='stats_ready_after_series_cutoff', deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipts', type=Path)
    parser.add_argument('archive_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.receipts, args.archive_root), indent=2, allow_nan=False))
