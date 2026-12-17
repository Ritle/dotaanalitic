"""Check completion and history feasibility for exposed late H3 EPL Masters series."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
from functools import cache
import json
from pathlib import Path

from audit_h3_expansion import digest, index, inspect_history
from build_h3_development_tables import DAY_US, EVIDENCE, micros
from plan_h3_after_1072296 import wallachia_cct_context
from plan_h3_training_follow_up import minimum_request_plan
from review_h3_birmingham_1078322 import add_observations
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import coverage
from review_h3_late_1144740 import load_maps
from review_h3_late_pilot_builds import read_pinned, require


ROOT = Path(__file__).resolve().parents[2]
PRIOR = (ROOT / EVIDENCE / 's3-04-h3-wallachia-1145366-late-extension.json',
         '05aa369c6d13047be624798ee2057155d3ad900edc7befdd3e51a1a86dfd337b')
LEAGUE = '19944'
CORPUS_LEAGUE = '24'
VALVE = '700d9bcfd4c90389522ad4d5b8974815af1456a7222392d1e1be7e73a93dc4b3'
REGISTRY = 'e8b4244d8fb415c23ded74b7761c64ab805a315f5029879817ef2cb7e62ec52a'
MANIFEST = '94b3c2741ba626a204f7d7942bc063531c7aced8d092a1fda709a6f4852ae7a0'
OUTCOMES = '4ebad584fa29c3bd2c0a3a0ba9be665f701fdcf5d559992616ca9d831454de7b'
META = '24bd5a3261e755527e1111f9c9a32fe8b69676e6948551c7075e2eb5788a3ce7'


def candidate_metadata(valve_path):
    prior = read_pinned(*PRIOR)
    valve = read_pinned(valve_path, VALVE)
    require(str(valve['info']['league_id']) == LEAGUE and not valve['node_groups']
            and prior['revised']['common'] == {'maps': 35, 'wholeSeries': 16}
            and not prior['revised']['queue'], 'Frozen late recovery window differs')
    maps = load_maps(prior)
    by_id = defaultdict(list)
    for row in valve['series_infos']:
        by_id[str(row['series_id'])].append(row)
    candidates, excluded = [], {}
    for row in prior['revised']['membershipExclusions']:
        if row['leagueId'] != CORPUS_LEAGUE:
            continue
        provider, series_id = json.loads(row['seriesKey'])
        require(provider == 'opendota' and row['status'] == 'ambiguous_or_missing_bracket_node',
                'Unexpected EPL membership state')
        (native,) = by_id[series_id]
        map_ids = list(map(str, native['match_ids']))
        if len(map_ids) != len(set(map_ids)) or set(map_ids) != set(row['observedMapIds']):
            excluded[series_id] = 'different_map_list'
            continue
        teams = [native['team_id_1'], native['team_id_2']]
        if native['series_type'] != 1 or len(map_ids) not in (2, 3) or min(teams) <= 0 or len(set(teams)) != 2:
            excluded[series_id] = 'invalid_format_or_teams'
            continue
        ordered = sorted(map_ids, key=lambda mid: int(maps[mid]['startedAtUs']))
        first = int(maps[ordered[0]]['startedAtUs'])
        require(ordered == map_ids and native['start_time'] * 10**6 == first
                and all(maps[mid]['seriesId'] == series_id and maps[mid]['isPro'] is True for mid in map_ids),
                'Native and frozen map identities disagree')
        candidates.append(dict(seriesId=series_id, mapIds=map_ids, teamIds=list(map(str, teams)), bestOf=3,
                               firstStartedAt=datetime.fromtimestamp(first // 10**6, timezone.utc).isoformat(),
                               cutoffAtUs=str(first)))
    require(len(candidates) == 18 and len(excluded) == 4 and sum(len(s['mapIds']) for s in candidates) == 39,
            'Pinned EPL candidate counts differ')
    return dict(format='h3-epl-late-series-metadata-v1', scope=prior['scope'], leagueId=LEAGUE,
                inputs={PRIOR[0].name: PRIOR[1], '19944.json': VALVE}, candidates=candidates, excluded=excluded)


def registry_guard(metadata, snapshot):
    require(snapshot['format'] == 'h3-epl-registry-snapshot-v1' and snapshot['candidateSha256'] == MANIFEST
            and snapshot['exposure']['revisions'], 'Different protection snapshot')
    seen = snapshot['exposure']['inventory']
    maps, series = set(seen['mapIds']), set(seen['openDotaSeriesIds'])
    require(all(row['seriesId'] in series and set(row['mapIds']) <= maps for row in metadata['candidates']),
            'An EPL map is absent from the exposed development inventory')
    require(not snapshot['claimTableInstalled'] or snapshot['claimTableReadable'],
            'Installed protection claims are unreadable')
    protected_maps = {row['id'] for row in snapshot['claimed'] if row['namespace'] == 'map'}
    protected_series = {row['id'] for row in snapshot['claimed'] if row['namespace'] == 'opendota_series'}
    require(not protected_series
            and all(protected_maps.isdisjoint(row['mapIds']) for row in metadata['candidates']),
            'EPL overlaps a registered cohort')

    policies = ROOT / 'tools/research'
    names = ('bo3-historical-v2-policy.json', 'player-hero-independent-policy.json',
             'player-hero-dl30-swiss-proposal.json', 'player-hero-dl31-main-event-proposal.json')
    raw = {name: (policies / name).read_bytes() for name in names}
    historical, independent, *future = (json.loads(raw[name]) for name in names)
    starts = [datetime.fromisoformat(row['firstStartedAt']) for row in metadata['candidates']]
    require(LEAGUE not in historical['primaryEditions'] and independent['status'] == 'prepared_not_registered'
            and all(max(starts) < datetime.fromisoformat(policy['window']['fromInclusive'])
                    for policy in future), 'EPL overlaps a fixed independent protocol')
    return {name: digest(raw[name]) for name in names}


def completion(candidate, maps, metadata, outcomes):
    wins = Counter()
    receipt_hashes = {}
    teams = None
    ended = 0
    for mid in candidate['mapIds']:
        frozen = maps[mid]
        source, meta = outcomes[mid], metadata[mid]
        outcome = source['outcome']
        if outcome['status'] != 'verified':
            return dict(status='map_outcome_unverified', missingMapId=mid)
        proof = outcome['sourceEvidence']
        radiant, dire = source['radiantTeamId'], source['direTeamId']
        current_teams = {radiant, dire}
        start, end = int(frozen['startedAtUs']), int(frozen['completedAtUs'])
        winner = frozen['radiantWin']
        if (outcome['matchId'] != mid or source['isPro'] is not True or source['ingestState'] != 'accepted'
                or not source['seriesSourceMatched'] or source['seriesId'] != meta['seriesId']
                or outcome['seriesId'] != meta['seriesId'] or not meta['seriesId']
                or meta['seriesProvider'] != 'opendota' or meta['sourceSeriesId'] != candidate['seriesId']
                or meta['leagueId'] != CORPUS_LEAGUE
                or outcome['dataRevision'] != source['dataRevision'] or outcome['dataRevision'] != meta['dataRevision']
                or proof['receiptId'] != outcome['outcomeReceiptId'] or proof['payloadSha256'] != frozen['receiptSha256']
                or outcome['teamAId'] != radiant or outcome['teamBId'] != dire or None in current_teams
                or len(current_teams) != 2 or (teams is not None and current_teams != teams)
                or type(winner) is not bool or outcome['teamAWon'] is not winner or source['radiantWin'] is not winner
                or start != micros(outcome['startedAt']) or end != micros(outcome['completedAt'])
                or not ended <= start < end <= micros(proof['receiptFetchedAt']) <= micros(outcome['labelVerifiedAt'])
                or max(wins.values(), default=0) >= 2):
            return dict(status='map_or_score_conflict', conflictingMapId=mid, mapReceiptSha256=receipt_hashes)
        teams = current_teams
        wins[radiant if winner else dire] += 1
        ended = end
        receipt_hashes[mid] = proof['payloadSha256']
    if max(wins.values()) != 2:
        return dict(status='best_of_three_incomplete', mapReceiptSha256=receipt_hashes)
    return dict(status='complete_from_native_series_and_verified_map_outcomes', mapReceiptSha256=receipt_hashes)


def complete_history_series(valve, maps, metadata, outcomes, exposed_maps):
    complete = {}
    seen = set()
    for row in valve['series_infos']:
        sid = str(row['series_id'])
        require(sid not in seen, 'Native league contains duplicate series')
        seen.add(sid)
        ids = list(map(str, row['match_ids']))
        if (row['series_type'] != 1 or len(ids) not in (2, 3) or len(set(ids)) != len(ids)
                or not set(ids) <= exposed_maps
                or not all(mid in maps and mid in outcomes and mid in metadata for mid in ids)):
            continue
        proof = completion(dict(seriesId=sid, mapIds=ids), maps, metadata, outcomes)
        if proof['status'] == 'complete_from_native_series_and_verified_map_outcomes':
            complete[sid] = ids
    return complete


def build(valve_path, provider_root, registry_path):
    metadata = candidate_metadata(valve_path)
    snapshot = read_pinned(registry_path, REGISTRY)
    policy_hashes = registry_guard(metadata, snapshot)
    valve = read_pinned(valve_path, VALVE)
    prior = read_pinned(*PRIOR)
    outcome_source = read_pinned(provider_root / 's304-history-coverage-source-r1.json', OUTCOMES)['source']
    require(outcome_source['syntheticOnly'] is False and outcome_source['request']['purpose'] == 'development_only',
            'Expected frozen development outcomes')
    outcomes = index(outcome_source['candidates'])
    leagues = index(read_pinned(ROOT / '.tools/s304-r2-metadata-r1.json', META))
    _, _, context, _, builds, clocks, profiles, _, scoped = wallachia_cct_context()
    maps = context['maps']
    add_observations(prior, builds, clocks)
    exposed_maps = set(snapshot['exposure']['inventory']['mapIds'])
    claimed_maps = {row['id'] for row in snapshot['claimed'] if row['namespace'] == 'map'}
    complete = complete_history_series(valve, maps, leagues, outcomes, exposed_maps - claimed_maps)
    pool = [row for row in historical_pool(maps, {}, build=None)
            if leagues[row['matchId']]['leagueId'] == CORPUS_LEAGUE and row['matchId'] not in scoped
            and row['matchId'] in exposed_maps and row['matchId'] not in claimed_maps]
    @cache
    def locator_missing(mid):
        try:
            archived_replay_receipt(maps[mid], int(LEAGUE), archive_root=provider_root)
        except ValueError as error:
            if str(error) != f'Missing pinned map receipt: {mid}':
                raise
            return True
        return False

    report_rows = []
    for candidate in metadata['candidates']:
        sid, ids = candidate['seriesId'], candidate['mapIds']
        terminal = completion(candidate, maps, leagues, outcomes)
        targets = [maps[mid] for mid in ids]
        cutoff = targets[0]
        oldest = int(targets[-1]['startedAtUs']) - 90 * DAY_US
        observed_builds = {mid: builds.get(mid) for mid in ids}
        known_builds = {build for build in observed_builds.values() if build is not None}
        exact_build = next(iter(known_builds)) if len(known_builds) == 1 else None
        blend_possible = len(known_builds) <= 1
        allowed = [m for m in pool if int(m['startedAtUs']) >= oldest
                   and (not exact_build or builds.get(m['matchId'], exact_build) == exact_build)]
        timely, possible = inspect_history(cutoff, allowed, clocks)
        complete_possible = [m for m in possible if m['matchId'] in complete.get(m['seriesId'], [])]
        same_build = {m['matchId'] for m in timely if exact_build and builds.get(m['matchId']) == exact_build}
        known = [m for m in timely if m['matchId'] in same_build]
        cap = {row['matchId']: coverage(complete_possible, row) for row in targets}
        exact = {row['matchId']: coverage(known, row) for row in targets}
        short = (minimum_request_plan(targets, known, complete_possible, builds, clocks, locator_missing,
                                      max_supplements=2)
                 if blend_possible and sid in complete and all(value['covered'] for value in cap.values()) else None)
        report_rows.append(dict(**candidate, completion=terminal, observedBuilds=observed_builds,
                                exactClientProfileBuild=exact_build if exact_build in profiles else None,
                                knownHistory=exact, possibleHistoryFromCompleteSeries=cap,
                                historyPlan=short))
    ranked = sorted((row for row in report_rows if row['historyPlan']),
                    key=lambda row: (row['historyPlan']['sourceChecks'], len(row['historyPlan']['possibleClockIds']),
                                     len(row['historyPlan']['missingLocatorIds']), row['cutoffAtUs']))
    return dict(format='h3-epl-late-series-review-v1', scope=prior['scope'], leagueId=LEAGUE,
                protection=dict(registryObservedAt=snapshot['exposure']['observedAt'],
                                exposureRevisions=len(snapshot['exposure']['revisions']),
                                claimTableInstalled=snapshot['claimTableInstalled'], matchedClaims=snapshot['claimed']),
                coverageBefore=prior['revised']['common'], admittedMaps=0, strictEligibleMaps=0,
                series=report_rows, excluded=metadata['excluded'], potentialSeries=[row['seriesId'] for row in ranked],
                nextSeries=ranked[0]['seriesId'] if ranked else None,
                wholeSeriesInHistoryPool=len(complete), providerRequests=0, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**metadata['inputs'], **policy_hashes, 'registry.json': REGISTRY,
                        's304-r2-metadata-r1.json': META, 's304-history-coverage-source-r1.json': OUTCOMES})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('valve_path', type=Path)
    parser.add_argument('provider_root', type=Path, nargs='?')
    parser.add_argument('registry_path', type=Path, nargs='?')
    args = parser.parse_args()
    require(bool(args.provider_root) == bool(args.registry_path), 'Archive and protection snapshot must be supplied together')
    result = build(args.valve_path, args.provider_root, args.registry_path) if args.registry_path else candidate_metadata(args.valve_path)
    print(json.dumps(result, indent=2, allow_nan=False))
