"""Verify the WBT history candidate for Wallachia 7 series 1072296 offline."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_after_1072323 import FOLLOW_UP_SERIES, ROOT
from review_h3_blast6_6694 import verify_locator
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from review_h3_wallachia7_8719282248 import pairs, utc
from review_h3_wallachia7_cross_event_6719 import BRACKETS, WBT, inventory


QUEUE = (
    ROOT / 'docs/evidence/s3-04-h3-training-follow-up-after-1072323.json',
    '0ed26ac04bf73816d05c5d02977582118e2b1b1950ac6e578b70ee2fc36c102b',
)
DONOR, COMPANION = '8719768511', '8719816242'
TARGET = '8721082163'
TEAMS = {9948273, 9949210}
PUBLIC_SERIES = 'https://fr.dotabuff.com/esports/teams/9948273'
FILES = {
    f'od-{DONOR}.json': '9f34d9da06f24f6c4446e45068f18569d68f3e48579905163d50637e03c53821',
    f'od-{COMPANION}.json': '6d340e5b868a111546f595861f2f850cee3737182ff89daba259192d1dd48d2c',
    f'replay-{DONOR}.json': '414d538c387f515e60f332e6428c3df27afbdc343ce4ed4524dfacaa95a33806',
    f'stratz-{DONOR}.json': '49cee82c10db2e26185f4d1663eaec5d39f4bad624d0e7fed20c9bcb3eacbbb6',
}


def series_evidence(archive, matches):
    maps, rosters = [], []
    for raw, mid in zip(matches, (DONOR, COMPANION), strict=True):
        require(str(raw['match_id']) == mid and raw['leagueid'] == WBT and raw['series_type'] == 1
                and len(raw['players']) == 10 and type(raw['radiant_win']) is bool
                and {raw[f'{side}_team_id'] for side in ('radiant', 'dire')} == TEAMS, 'Different WBT map or teams')
        native, = [row for row in archive['series_infos'] if row['series_id'] == raw['series_id']]
        require(native['series_type'] == 1 and native['match_ids'] == [mid]
                and native['start_time'] == raw['start_time']
                and {native['team_id_1'], native['team_id_2']} == TEAMS, 'Different Valve WBT map membership')
        roster = {}
        for side in ('radiant', 'dire'):
            slots = {p['player_slot']: p['account_id'] for p in raw['players']
                     if (p['player_slot'] >= 128) == (side == 'dire')}
            expected = range(128, 133) if side == 'dire' else range(5)
            require(set(slots) == set(expected) and len(set(slots.values())) == 5
                    and all(type(account) is int and account > 0 for account in slots.values()),
                    'Incomplete WBT roster')
            roster[raw[f'{side}_team_id']] = set(slots.values())
        require(not set.intersection(*roster.values()), 'WBT player appears on both sides')
        rosters.append(roster)
        winner = raw['radiant_team_id'] if raw['radiant_win'] else raw['dire_team_id']
        maps.append(dict(matchId=mid, nativeSeriesId=str(native['series_id']),
                         startedAt=utc(raw['start_time']), durationSeconds=raw['duration'],
                         radiantTeamId=str(raw['radiant_team_id']), direTeamId=str(raw['dire_team_id']),
                         radiantKills=raw['radiant_score'], direKills=raw['dire_score'],
                         winnerTeamId=str(winner)))
    first, second = matches
    bracket = source_membership(archive, {DONOR, COMPANION}, maps[0]['nativeSeriesId'])
    same_day = [row['match_ids'] for row in archive['series_infos']
                if row['start_time'] // 86400 == first['start_time'] // 86400
                and {row['team_id_1'], row['team_id_2']} == TEAMS]
    require(rosters[0] == rosters[1] and [m['nativeSeriesId'] for m in maps] == ['1071969', '1071984']
            and all(m['winnerTeamId'] == '9949210' for m in maps)
            and sorted(same_day) == [[DONOR], [COMPANION]]
            and 0 < second['start_time'] - (first['start_time'] + first['duration']) < 1800
            and bracket['status'] == 'ambiguous_or_missing_bracket_node',
            'WBT maps do not corroborate the published result')
    return dict(publisher=PUBLIC_SERIES, publishedFormat='BO2', publishedResult='loodowolfs 2:0 Мясные колбаски',
                sameFiveAccountsPerTeam=True, valveBracketStatus=bracket['status'], valveSeriesType=1, maps=maps)


def build(archive_root, receipts):
    queue = read_pinned(*QUEUE)
    require(queue['sourcePinsSha256'] == digest(PINS.read_bytes()) and queue['strictEligibleMaps'] == 0
            and queue['trainingWholeSeries'] == {'maps': 186, 'wholeSeries': 88}, 'Training baseline differs')
    scan = queue['externalPairScan']
    candidate, = [row for row in scan['candidates'] if row['matchId'] == DONOR]
    series, = [row for row in queue['exact']['partlyCovered'] if row['seriesId'] == FOLLOW_UP_SERIES]
    cutoff = int(series['cutoffAtUs'])
    require(scan['seriesId'] == FOLLOW_UP_SERIES and scan['targetId'] == TARGET
            and scan['build'] == series['build'] == '6719' and scan['cutoffAt'] == utc(cutoff // 10**6),
            'Target scope differs')
    sources = load_sources()
    maps = index(sources['history']['maps'])
    entries, drafts = inventory(archive_root, maps, index(sources['meta']))
    entry, target = entries[DONOR], maps[TARGET]
    require(target['seriesId'] == FOLLOW_UP_SERIES and int(target['startedAtUs']) == cutoff,
            'Wallachia map or cutoff differs')
    start, end = entry['start_time'], entry['start_time'] + entry['duration']
    require(entry['leagueid'] == candidate['providerLeagueId'] == WBT
            and entry['tier'] == candidate['openDotaTier'] == 'professional'
            and candidate['completedAt'] == utc(end) and end * 10**6 < cutoff
            and {DONOR, COMPANION}.isdisjoint(maps), 'WBT source scope differs')
    donor = dict(matchId=DONOR, seriesId=entry['series_id'], isPro=True,
                 startedAtUs=str(start * 10**6), completedAtUs=str(end * 10**6),
                 receiptSha256=FILES[f'od-{DONOR}.json'], players=drafts[DONOR])
    raw = {name: read_pinned(receipts / name, sha) for name, sha in FILES.items()}
    bracket = read_pinned(archive_root / f'external-6719-valve-league-{WBT}.json', BRACKETS[WBT])
    require(bracket['info']['league_id'] == WBT, 'Different Valve league')
    membership = series_evidence(bracket, [raw[f'od-{DONOR}.json'], raw[f'od-{COMPANION}.json']])
    url = verify_locator(donor, raw[f'od-{DONOR}.json'], league=str(WBT))
    header = captured_header(DONOR, donor, raw[f'replay-{DONOR}.json'])
    require(header['url'] == url and header['serverBuild'] == series['build'], 'Different WBT replay')
    clock = clock_row(donor, raw[f'stratz-{DONOR}.json'], True, league=WBT, version=183)
    require(clock['parsedDateTime'] is None and clock['statsDateTime'] is None
            and not processed_before(clock, cutoff), 'WBT availability evidence changed')
    matching = pairs(target, False) & (pairs(donor, False) | pairs(donor, True))
    require(sorted(map(list, matching)) == candidate['radiantAllyPairs'] == [[21, 79]], 'Different ally pair')
    position = series['targetIds'].index(TARGET)
    prior = series['allVerifiedLeagues'][position]
    history = [maps[mid] for mid in prior['historyIds']]
    require(coverage(history, target) == prior and not prior['covered'], 'Prior coverage differs')
    hypothetical = coverage([*history, donor], target)
    require(hypothetical['covered'], 'WBT pair does not cover the target even hypothetically')
    return dict(format='h3-wallachia7-wbt-8719768511-source-review-v1', scope='previously_exposed_train_only',
                queueSha256=QUEUE[1], trainingWholeSeries=queue['trainingWholeSeries'], strictEligibleMaps=0,
                targetSeriesId=FOLLOW_UP_SERIES, targetMatchId=TARGET, cutoffAt=scan['cutoffAt'],
                sourceMatchId=DONOR, sourceCompletedAt=utc(end), sourceBuild=header['serverBuild'],
                sourceSeries=membership, processing=clock, availableBeforeCutoff=None, eligibleHistory=False,
                priorCoverage=prior, hypotheticalCoverage=hypothetical,
                receiptSha256={**FILES, 'valveLeague': BRACKETS[WBT]},
                decision='processing_times_unconfirmed', trainingRevisionCandidate=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    parser.add_argument('receipts', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.receipts), indent=2, allow_nan=False))
