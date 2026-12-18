"""Reconcile archived H3 calibration inputs and prioritize one-source recovery."""
import argparse
import base64
from collections import Counter, defaultdict
import json
from pathlib import Path
import subprocess

from audit_h3_expansion import PINS, digest, index, inspect_history
from build_h3_development_tables import (
    BASE_FEATURES, BRIDGE, EVIDENCE, PROFILE_ORDER, micros, profile_values, project_history, validate_history,
)
from freeze_h3_1065960_training_revision import canonical
import h3_calibration_sources as evidence
from plan_h3_after_1072296 import wallachia_cct_context
from plan_h3_series_requests import EVENTS
from review_h3_birmingham_1078322 import add_observations
from review_h3_birmingham_build import archived_replay_url
from review_h3_ewc_clocks import coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_8719282248 import utc


TABLE = (EVIDENCE / 's3-04-h3-common-development-tables.json',
         'dc0066c18bfe743e4b379384a9b954e40dd914b2b01d1b8481497778c7bf1f49')
REPORTS = (
    (EVIDENCE / 's3-04-h3-ewc-calibration-batch.json',
     '2ee6d875c890121cb0be8a3706f8306f342e631c5697e7b34c91a80ad9242931'),
    (EVIDENCE / 's3-04-h3-ewc-calibration-next.json',
     '9cc1303959e5b7cd1d3a3a69ca11e1fb9d41eaf60cacc3eb3226ae8f603e9719'),
    (EVIDENCE / 's3-04-h3-ewc-1118588.json',
     '092b63259a68f777ebda77d73db1158de08e041d0bfad207bf564efa8cc8c0f1'),
)
PROFILE_PINS = {
    '6854': (EVIDENCE / 's3-04-h3-ewc-6854.json',
             '609c3f5b37270d8e168552350816023f6b93dbf5df812875aa9eb4de481222d0'),
    '6856': (EVIDENCE / 's3-04-h3-ewc-6856.json',
             '58bbb9ce1f0ef101f19f1408e8658cc93b418fc38f937a4e63892604105d6b4c'),
}
BRACKETS = {
    '19785': ('h3-gqueue-brackets/19785.json', '821f99847a1dff88efbbcd796888bcbc9fa6807c6a6bf08c29e90ed194fceb45'),
    '19719': ('h2-membership-valve-20261123/19719.json', '098fe6681a4ccffd05e45083eaa74a6bf592803b16c94980802718f3918ac206'),
    '19944': ('h3-gqueue-brackets/19944.json', '700d9bcfd4c90389522ad4d5b8974815af1456a7222392d1e1be7e73a93dc4b3'),
}
EWC_PATCH = (EVIDENCE / 's3-04-h3-ewc-patch.json',
             'b8a69a64fee81ac1b17983123286751fde0ebcffdb154d4f6425aa021ccd0943')


def double_ready(clock, cutoff):
    return clock is not None and processed_before(clock, cutoff)


def matching_single_sources(gaps, possible, builds, clocks, cutoff, time_hint):
    """A single map must fill every outstanding draft gap on the same build."""
    need_builds = {build for _, build, _ in gaps}
    if len(need_builds) != 1:
        return []
    build, = need_builds
    results = []
    for donor in possible:
        mid = donor['matchId']
        known = builds.get(mid)
        if known not in (None, build) or not all(coverage([*prior, donor], target)['covered']
                                                for target, _, prior in gaps):
            continue
        missing = ([] if known else ['replayBuild'])
        if not double_ready(clocks.get(mid), cutoff):
            missing.append('processingTimes')
        results.append(dict(matchId=mid, sourceSeriesId=donor['seriesId'], missingEvidence=missing,
                            beforeArchiveHint=known is None and int(donor['startedAtUs']) < time_hint,
                            completedAt=utc(int(donor['completedAtUs']) // 10**6)))
    return sorted(results, key=lambda row: (row['beforeArchiveHint'], len(row['missingEvidence']),
                                            -micros(row['completedAt']), row['matchId']))


def inventory(sources, provider_root, pins):
    maps, meta = index(sources['history']['maps']), index(sources['meta'])
    catalogue = {row['leagueId']: row for row in read_pinned(*EVENTS)['events']}
    pins[Path(EVENTS[0]).name] = EVENTS[1]
    archives = {}
    for league, (name, sha) in BRACKETS.items():
        archive = read_pinned(provider_root / name, sha)
        require(str(archive['info']['league_id']) == league, 'Wrong league bracket')
        archives[league] = archive
        pins[name] = sha
    members, groups = defaultdict(set), defaultdict(dict)
    for mid, row in meta.items():
        members[(row['seriesProvider'], row['sourceSeriesId'])].add(mid)
    for row in sources['h2']['rows']:
        if row['nominalWindow'] == 'calibration' and row['pairedEligible']:
            group = groups[catalogue[meta[row['matchId']]['leagueId']]['providerLeagueId']]
            group.setdefault(row['seriesKey'], []).append(row['matchId'])
    result, totals = {}, {}
    for league, series in sorted(groups.items()):
        tally = Counter()
        complete = []
        archive = archives.get(league)
        for key, ids in sorted(series.items()):
            ids.sort(key=lambda mid: (int(maps[mid]['startedAtUs']), mid))
            provider, sid = json.loads(key)
            proof = source_membership(archive, members[(provider, sid)], sid, check_score=True) if archive else {
                'status': 'missingBracketReceipt',
            }
            status = proof['status']
            if status == 'complete_map_list' and set(proof['sourceMapIds']) != set(ids):
                status = 'incompletePairedMaps'
            tally[status] += 1
            if status == 'complete_map_list':
                complete.extend(ids)
                result[key] = dict(leagueId=league, maps=ids, membership=proof)
        totals[league] = dict(pairedMaps=sum(map(len, series.values())), observedSeries=len(series),
                              membership=dict(tally), completeSeriesMaps=len(complete))
    return result, totals


def compatible_profiles(sources, profiles, pins):
    client_bytes = base64.b64decode(sources['ewcSource']['files']['6852']['scripts/npc/npc_heroes.txt'], validate=True)
    hints = {}
    for build, pin in PROFILE_PINS.items():
        proof = read_pinned(*pin)
        client = proof['client']
        require(proof['sourcePinsSha256'] == pins[PINS.name] and client['build'] == build
                and client['matches6852'] is True and client['resource']['sha256'] == digest(client_bytes)
                and client['resource']['size'] == len(client_bytes),
                'EWC hero profile resource differs')
        profiles[build] = profiles['6852']
        hints[build] = min(micros(client[k]) for k in ('steamTrackingCommitAt', 'dotabuffCommitAt'))
        pins[pin[0].name] = pin[1]
    hints['6852'] = micros(read_pinned(*EWC_PATCH)['archiveCommitAt'])
    pins[EWC_PATCH[0].name] = EWC_PATCH[1]
    return hints


def target_profile(target, baseline, builds, profiles, refs, sources):
    team_a = baseline['teamASide']
    require(team_a in ('radiant', 'dire'), 'Unknown target side')
    sides = [sorted(p['heroId'] for p in target['players'] if (p['slot'] < 128) == radiant)
             for radiant in (team_a == 'radiant', team_a != 'radiant')]
    ref = next(sha for at, sha in refs if at < int(target['startedAtUs']))
    return sides, ref, profile_values(profiles, builds[target['matchId']], sides, sources['cat-' + ref])


def calibration_rows(candidates, previous, baseline, maps, builds, clocks, profiles, sources, pool):
    leagues, games = evidence.source_calendar()

    def verify(rows, packets):
        evidence.check_series(rows, packets, leagues, games)

    return _assemble_rows(candidates, previous, baseline, maps, builds, clocks, profiles, sources, pool,
                          verify=verify)


def _assemble_rows(candidates, previous, baseline, maps, builds, clocks, profiles, sources, pool, *, verify):
    refs = [(micros(row['commit']['committer']['date']), row['sha']) for row in sources['refs']]
    ready, known_gaps, unknown, bridge_history, additions = {}, {}, [], {}, []
    for key, series in sorted(candidates.items()):
        targets = [maps[mid] for mid in series['maps']]
        first = targets[0]
        cutoff = int(first['startedAtUs'])
        if not all(m['matchId'] in builds for m in targets):
            unknown.append(key)
            continue
        timely, possible = inspect_history(first, pool, clocks)
        gaps = []
        rows = []
        for target in targets:
            mid = target['matchId']
            build = builds[mid]
            row = baseline[mid]
            require(row['nominalWindow'] == 'calibration' and row['seriesKey'] == key
                    and micros(row['startedAt']) == int(target['startedAtUs']), 'Calibration cohort changed')
            sides, ref, values = target_profile(target, row, builds, profiles, refs, sources)
            if values is None:
                gaps.append((target, build, None))
                continue
            history = [maps[hid] for hid in previous[mid]['historyIds']] if mid in previous else [
                earlier for earlier in timely if builds.get(earlier['matchId']) == build
            ]
            validate_history(history, first, key, build, builds, clocks, {})
            require(all(maps[h['matchId']] == h for h in history), 'Conflicting history payload')
            measured = coverage(history, target)
            if not measured['covered']:
                gaps.append((target, build, history))
                continue
            rows.append(dict(matchId=mid, window='calibration', seriesKey=key, startedAt=row['startedAt'],
                             teamASide=row['teamASide'], serverBuild=build, featureHistoryCutoffAtUs=str(cutoff),
                             catalogueRevision=ref, teamA=sides[0], teamB=sides[1],
                             historyIds=measured['historyIds'], h2=[row['inputs'][k] for k in BASE_FEATURES],
                             profiles=values))
        if gaps:
            known_gaps[key] = (gaps, possible, cutoff)
            continue
        verify(rows, maps)
        ready[key] = series['maps']
        for row in rows:
            additions.append(row)
            for hid in row['historyIds']:
                if hid not in bridge_history:
                    bridge_history[hid] = project_history(maps[hid])
    computed = subprocess.run(
        ['node', '--disable-warning=ExperimentalWarning', '--experimental-strip-types', str(BRIDGE)],
        input=canonical(dict(history=bridge_history, common=additions, h2Order=BASE_FEATURES, profileOrder=PROFILE_ORDER)),
        capture_output=True, timeout=60, check=True,
    )
    return ready, known_gaps, unknown, json.loads(computed.stdout)


def one_history_pilots(unknown, candidates, maps, meta, builds, clocks, pool, provider_root):
    options = []
    for key in unknown:
        series = candidates[key]
        targets = [maps[mid] for mid in series['maps']]
        first = targets[0]
        cutoff = int(first['startedAtUs'])
        league = meta[first['matchId']]['leagueId']
        _, possible = inspect_history(first, (row for row in pool if meta[row['matchId']]['leagueId'] == league), clocks)
        for donor in possible:
            mid = donor['matchId']
            related = [*series['maps'], mid]
            if len({builds[item] for item in related if item in builds}) > 1:
                continue
            if not all(coverage([donor], target)['covered'] for target in targets):
                continue
            headers = [item for item in related if item not in builds]
            source_sha = {}
            for item in headers:
                try:
                    archived_replay_url(maps[item], int(series['leagueId']), archive_root=provider_root)
                except ValueError as error:
                    if str(error) != 'Missing pinned map receipt: ' + item:
                        raise
                else:
                    source_sha[item] = maps[item]['receiptSha256']
            clock_ids = [] if double_ready(clocks.get(mid), cutoff) else [mid]
            options.append(dict(seriesKey=key, leagueId=series['leagueId'], targetMapIds=series['maps'],
                                cutoffAt=utc(cutoff // 10**6), historyMapId=mid, historySeriesId=donor['seriesId'],
                                headerIds=headers, archivedLocatorSha256=source_sha,
                                clockIdsIfBuildMatches=clock_ids, mapsIfVerified=len(targets)))
    order = lambda row: (len(row['headerIds']) - len(row['archivedLocatorSha256']),
                         len(row['headerIds']) + len(row['clockIdsIfBuildMatches']),
                         -row['mapsIfVerified'], row['cutoffAt'], row['seriesKey'], row['historyMapId'])
    first_per_series = {}
    for row in sorted(options, key=order):
        first_per_series.setdefault(row['seriesKey'], row)
    return list(first_per_series.values())


def build(provider_root):
    table = read_pinned(*TABLE)
    previous = index([row for row in table['rows'] if row['window'] == 'calibration'])
    require(table['windows']['calibration']['common'] == {'maps': 4, 'wholeSeries': 2},
            'Earlier calibration table differs')
    _, _, context, _, builds, clocks, profiles, _, excluded = wallachia_cct_context()
    sources = context['sources']
    maps, baseline = context['maps'], index(sources['h2']['rows'])
    pins = {TABLE[0].name: TABLE[1], PINS.name: digest(PINS.read_bytes())}
    candidates, league_counts = inventory(sources, provider_root, pins)
    require(sum(row['pairedMaps'] for row in league_counts.values()) == table['windows']['calibration']['h2Eligible']['maps'],
            'Calibration denominator differs from the frozen table')
    for pin in REPORTS:
        report = read_pinned(*pin)
        require(report['sourcePinsSha256'] == pins[PINS.name] and report['strictEligibleMaps'] == 0,
                'Archived calibration evidence uses another cohort')
        add_observations(report, builds, clocks)
        pins[pin[0].name] = pin[1]
    hints = compatible_profiles(sources, profiles, pins)
    pool = [row for mid, row in maps.items() if mid not in excluded]
    ready, gaps, unknown, tables = calibration_rows(candidates, previous, baseline, maps, builds, clocks,
                                                    profiles, sources, pool)
    verified = index(tables['rows'])
    require(all(verified[mid] == row for mid, row in previous.items())
            and tables['orders'] == table['featureOrder']
            and set(ready) == set(report['calibrationWholeSeries']['after']['series']),
            'Preserved inputs or archived whole-series coverage differ')
    exact = {}
    for key, (outstanding, possible, cutoff) in gaps.items():
        completed_profiles = all(prior is not None for _, _, prior in outstanding)
        builds_in_gap = {b for _, b, _ in outstanding}
        hint = max(hints.get(b, 0) for b in builds_in_gap)
        leads = matching_single_sources(outstanding, possible, builds, clocks, cutoff, hint) if completed_profiles else []
        exact[key] = dict(targetMapIds=candidates[key]['maps'], cutoffAt=utc(cutoff // 10**6),
                          maps=[dict(matchId=row['matchId'], serverBuild=b, profileVerified=prior is not None,
                                     coverage=coverage(prior, row) if prior is not None else None)
                                for row, b, prior in outstanding],
                          archiveSearchHint=utc(hint // 10**6) if hint else None,
                          candidateCount=len(leads), oneConfirmationCount=sum(
                              not row['beforeArchiveHint'] and len(row['missingEvidence']) == 1 for row in leads),
                          candidates=leads[:5])
    pilots = one_history_pilots(unknown, candidates, maps, index(sources['meta']), builds, clocks, pool, provider_root)
    minimum = sources['floors']['sampleFloors']['calibrationMaps']
    return dict(format='h3-calibration-recovery-plan-v1', scope='previously_exposed_development_only', inputs=pins,
                previousCommon=dict(maps=len(previous), wholeSeries=2),
                verifiedCommon=dict(maps=len(verified), wholeSeries=len(ready)), minimumMaps=minimum,
                remainingMaps=max(0, minimum - len(verified)), leagueInventory=league_counts,
                knownBuildGaps=exact, seriesMissingTargetBuild=len(unknown), oneHistoryMapPilots=pilots,
                featureOrder=tables['orders'], addedCalibrationRows=[row for mid, row in verified.items() if mid not in previous],
                independentTargetsAdded=0, strictEligibleMaps=0, providerRequests=0,
                trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root), indent=2, allow_nan=False))
