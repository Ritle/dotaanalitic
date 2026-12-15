"""Reproduce the 1065960 cross-event history diagnostic from pinned local evidence."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import differences, index
from collect_h3_replay_batch import verified_donor
from plan_h3_dreamleague25_profile_gaps import possible_history
from review_h3_birmingham_1078322 import add_observations
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from run_h3_training_campaign import load_campaign


ROOT = Path(__file__).resolve().parents[2]
CAMPAIGN = 'dreamleague28-6709-1065958'
SERIES = '1065960'
BUILD = '6709'
SNAKE_LEAGUE = 19054
EXTERNAL_IDS = ('8695676577', '8695719737')
TARGET_IDS = ('8696407511', '8696488308')
DREAMLEAGUE_DONOR = '8695931779'
BASELINE = {'maps': 178, 'wholeSeries': 85}
PREVIOUS = (
    ROOT / 'docs/evidence/s3-04-h3-dreamleague28-6709-cross-event-history.json',
    'c63879fb144afecece08f7ff11c388a1fdde6761c568318362da2cfcbcb01ef9',
)
CHECKPOINT = (
    Path(f'docs/evidence/s3-04-h3-{CAMPAIGN}-campaign-result.json'),
    '18d95f7e45c2e58a7b7d789c0b419fdcaa981f181b0c0544fed3ec7f4615336d',
)
# Manually corroborated public results. Values are ordered by map and then by side.
PUBLIC_SOURCES = {
    'exactMapIds': 'https://dltv.org/matches/425062/yangon-galacticos-vs-atlantis-lunar-snake-trophy-6',
    'mapOne': 'https://cyberscore.live/en/matches/atlantis-2-0-vs-yangon-galacticos-164688/',
    'mapTwo': 'https://cyberscore.live/en/matches/yangon-galacticos-vs-atlantis-2-0-165860/',
    'seriesResult': 'https://www.sofascore.com/esports/match/atlantis-20-yangon-galacticos/lFYcseppj',
}
MAP_RESULTS = (
    (1708, 34, 14, True, ('Atlantis 2.0', 'Yangon Galacticos'), (10048511, 8944230)),
    (2045, 19, 34, False, ('Yangon Galacticos', 'Atlantis 2.0'), (7653080, 10048511)),
)


def verify_observations(cache, row, evidence, league):
    mid = row['matchId']
    receipt = read_pinned(cache / f'replay-{mid}.json', evidence['replaySha256'])
    require(captured_header(mid, row, receipt)['serverBuild'] == BUILD, 'Replay build differs')
    receipt = read_pinned(cache / f'stratz-{mid}.json', evidence['clockReceiptSha256'])
    clock = clock_row(row, receipt, True, league=league, version=183)
    require(all(clock[k] == evidence[k] for k in ('parsedDateTime', 'statsDateTime')), 'Clock differs')
    return clock


def verify_external(archive, prior, cutoff):
    cache = archive / 'external-6709-cross-receipts'
    facts = prior['observedExternalSources']
    valve = read_pinned(archive / 'external-6709-valve-league-19054.json',
                        facts[EXTERNAL_IDS[0]]['valveLeagueSha256'])
    require(valve['info']['league_id'] == SNAKE_LEAGUE, 'Wrong Valve league')
    donors, observations, rosters = [], [], []
    for mid, expected in zip(EXTERNAL_IDS, MAP_RESULTS, strict=True):
        ev = facts[mid]
        od = read_pinned(cache / f'opendota-{mid}.json', ev['opendotaSha256'])
        sides = (od['radiant_team'], od['dire_team'])
        names = tuple(team['name'] for team in sides)
        ids = (od['radiant_team_id'], od['dire_team_id'])
        require((od['duration'], od['radiant_score'], od['dire_score'], od['radiant_win'], names, ids)
                == expected, 'Map result differs from the public record')
        native = str(od['series_id'])
        require(str(od['match_id']) == mid and od['leagueid'] == SNAKE_LEAGUE
                and od['league']['tier'] == 'professional' and od['lobby_type'] == 1
                and od['series_type'] == 1 and native == ev['seriesId'], 'External map identity differs')
        info, = [r for r in valve['series_infos'] if mid in map(str, r['match_ids'])]
        require(str(info['series_id']) == native and list(map(str, info['match_ids'])) == [mid]
                and {info['team_id_1'], info['team_id_2']} == set(ids)
                and info['start_time'] == od['start_time']
                and source_membership(valve, {mid}, native)['status'] == 'ambiguous_or_missing_bracket_node',
                'Valve membership evidence differs')
        by_team = {}
        for side, name in enumerate(names):
            accounts = {p['account_id'] for p in od['players'] if p['player_slot'] // 128 == side}
            require(len(accounts) == 5 and all(type(a) is int and a > 0 for a in accounts),
                    'Incomplete side-specific account evidence')
            by_team[name] = accounts
        require(not set.intersection(*by_team.values()), 'Accounts overlap across sides')
        rosters.append(by_team)
        start = od['start_time']
        row = dict(matchId=mid, seriesId=native, isPro=True, receiptSha256=ev['opendotaSha256'],
                   startedAtUs=str(start * 10**6), completedAtUs=str((start + od['duration']) * 10**6),
                   players=[dict(slot=p['player_slot'], heroId=p['hero_id'], kills=p['kills'])
                            for p in od['players']])
        clock = verify_observations(cache, row, ev, SNAKE_LEAGUE)
        timely = processed_before(clock, cutoff)
        donors.append(row)
        observations.append(dict(matchId=mid, nativeSeriesId=native, teamIdsBySide=ids, teamsBySide=names,
                                 durationSeconds=od['duration'], killsBySide=expected[1:3],
                                 radiantWin=od['radiant_win'], readyAt=ev['readyAtUtc'], timely=timely))
    require(rosters[0] == rosters[1] and [o['timely'] for o in observations] == [True, False]
            and int(donors[0]['completedAtUs']) < int(donors[1]['startedAtUs'])
            < int(donors[1]['completedAtUs']) < cutoff, 'External series chronology or lineup differs')
    return donors[0], observations


def report(archive, dreamleague_valve, *, context=None):
    prior = read_pinned(*PREVIOUS)
    checkpoint = read_pinned(*CHECKPOINT)
    require(checkpoint['trainingWholeSeries'] == BASELINE and checkpoint['strictEligibleMaps'] == 0,
            'Coverage checkpoint differs')
    if context is None:
        context = load_campaign(CAMPAIGN)
    maps = context['maps']
    targets = [maps[mid] for mid in TARGET_IDS]
    cutoff = int(targets[0]['startedAtUs'])
    prior_series = prior['series'][SERIES]
    require(cutoff == int(prior_series['cutoffAtUs']) and all(t['isPro'] is True for t in targets),
            'Target scope differs')
    native = read_pinned(dreamleague_valve, '854caf4f89b4e93cc8928c9c09e17e7ad615031d01b89687c8be56580a5b0487')
    require(source_membership(native, set(TARGET_IDS), SERIES, check_score=True)['status'] == 'complete_map_list',
            'Target series is incomplete')
    external, observations = verify_external(archive, prior, cutoff)
    donor = maps[DREAMLEAGUE_DONOR]
    evidence = prior_series['additionalDreamLeagueEvidence']
    require(source_membership(native, set(evidence['sourceMembership']['sourceMapIds']),
                              donor['seriesId'], check_score=True) == evidence['sourceMembership'],
            'DreamLeague donor lacks verified membership')
    require(int(donor['completedAtUs']) < cutoff and donor['seriesId'] != SERIES, 'DreamLeague donor overlaps target')
    cache = archive / 'external-6709-cross-receipts'
    league = context['event']['providerLeagueId']
    require(processed_before(verify_observations(cache, donor, evidence, int(league)), cutoff),
            'DreamLeague donor was too late')
    first = TARGET_IDS[0]
    receipt = read_pinned(cache / f'replay-{first}.json', prior_series['newTargetReplaySha256'][first])
    require(captured_header(first, targets[0], receipt)['serverBuild'] == BUILD, 'First target build differs')
    builds, clocks = context['builds'].copy(), context['clocks'].copy()
    accepted, = checkpoint['rounds']
    require(accepted['decision'] == 'accepted', 'Baseline round is not accepted')
    add_observations(accepted, builds, clocks)
    require(builds.get(TARGET_IDS[1]) == BUILD, 'Second target build differs')
    meta = index(context['sources']['meta'])
    membership = context['state']['membership']
    pool = [m for m in historical_pool(maps, builds, build=BUILD)
            if m['isPro'] is True and meta[m['matchId']]['leagueId'] == context['event']['leagueId']
            and m['matchId'] in context['eligible'] and verified_donor(membership, m, SERIES)]
    known, _ = possible_history(targets[0], pool, clocks, builds, BUILD)
    additions = {external['matchId'], DREAMLEAGUE_DONOR}
    require(not additions.intersection(m['matchId'] for m in known), 'Duplicate history map')
    projected = {}
    for target in targets:
        mid = target['matchId']
        sides = [[p['heroId'] for p in target['players'] if (p['slot'] >= 128) == dire]
                 for dire in (False, True)]
        only_same_event = coverage([*known, donor], target)
        full = coverage([*known, external, donor], target)
        profile = differences(context['profile'], sides)
        require(full['covered'] and profile is not None
                and {'build': BUILD, 'history': full, 'profile': profile}
                == prior_series['coverageIncludingBothNewSources'][mid], 'Previous diagnostic differs')
        projected[mid] = dict(sameEventWithNewDonor=only_same_event, crossEventWithNewDonor=full, profile=profile)
    return dict(format='h3-1065960-cross-event-reproduction-v1', seriesId=SERIES, build=BUILD,
                cutoffAt=datetime.fromtimestamp(cutoff // 10**6, timezone.utc).isoformat(),
                publicSources=PUBLIC_SOURCES, publicSeriesBestOf=3, publicSeriesScore=[0, 2],
                externalMaps=observations, sameSteamAccountsByTeam=5,
                scope='conditional_training_diagnostic', sharedTrainingCoverage=BASELINE, strictEligibleMaps=0,
                addedTrainingMaps=0, results=projected)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt_root', type=Path)
    parser.add_argument('dreamleague_valve_archive', type=Path)
    args = parser.parse_args()
    print(json.dumps(report(args.receipt_root, args.dreamleague_valve_archive), indent=2, allow_nan=False))
