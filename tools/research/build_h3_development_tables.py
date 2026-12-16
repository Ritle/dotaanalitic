"""Replay the three H3 development feature sets on one whole-series cohort."""
import argparse
from collections import defaultdict
from datetime import datetime
import json
from math import isfinite
from pathlib import Path
import subprocess

from audit_h3_expansion import PINS, WINDOWS, differences, digest, index, inspect_history
from freeze_h3_1065960_training_revision import BASE_FEATURES, PROOF as LEGACY_PROOF, canonical
from freeze_h3_200_training_revision import EVIDENCE
from plan_h3_after_1072296 import wallachia_cct_context
from plan_h3_after_1088795 import verify_boundaries
from review_h3_dreamleague_1065960_cross_event import PREVIOUS as LEGACY_EXTERNAL
from review_h3_ewc_clocks import coverage, processed_before
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_8719282248 import ROOT


REVISION = (EVIDENCE / 's3-04-h3-200-training-revision.json',
            'f82accff5d89bf3f5eee9fde2b11948f45850b43fea69931d2999d762f3b6bf9')
PROFILE_FEATURES = {
    'controlHeroCountDelta': 'Disabler',
    'initiationHeroCountDelta': 'Initiator',
    'burstHeroCountDelta': 'Nuker',
    'durabilityHeroCountDelta': 'Durable',
    'escapeHeroCountDelta': 'Escape',
    'pushHeroCountDelta': 'Pusher',
}
PROFILE_ORDER = ('moveSpeedDeltaPer10', 'attackRangeDeltaPer100', *PROFILE_FEATURES)
BRIDGE = ROOT / 'tools/research/materialize-h3-development-inputs.mts'
EXTERNAL_RECEIPTS = {
    '8695676577': 'external-6709-cross-receipts/opendota-8695676577.json',
    '8718909166': 'external-6719-receipts/od-8718909166.json',
    '8719745157': 'cct-1072296-receipts/od-8719745157.json',
    '8732455100': 'birmingham-6725-cross-event-receipts/od-8732455100.json',
    '8736709181': 'birmingham-6725-cross-event-receipts/od-8736709181.json',
    '8696922169': 'od-8696922169.json',
    '8699805664': 'od-8699805664.json',
    '8777437242': 'od-8777437242.json',
}
FLOOR_KEYS = dict(zip(WINDOWS, ('trainMaps', 'validationMaps', 'calibrationMaps', 'developmentTestMaps'), strict=True))
DAY_US = 86_400_000_000
SLOTS = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]


def micros(value):
    return int(datetime.fromisoformat(value).timestamp() * 10**6)


def collect_frozen_additions(revision, pins):
    output = {}
    current = revision
    while True:
        rows = index(current['additions'])
        require(rows.keys().isdisjoint(output), 'Repeated frozen addition')
        output.update(rows)
        parents = [(name, sha) for name, sha in current['inputs'].items() if name.endswith('-training-revision.json')]
        if not parents:
            require(current['before'] == {'maps': 178, 'wholeSeries': 85}, 'Unexpected root training revision')
            break
        (name, sha), = parents
        require(name not in pins, 'Training revision loop')
        pins[name] = sha
        parent = read_pinned(EVIDENCE / name, sha)
        require(current['before'] == parent['after']
                and all(current['series'][key] == members for key, members in parent['series'].items()),
                'Ancestor training membership differs')
        current = parent
    inherited = sum(map(len, current['series'].values())) - len(current['additions'])
    require(len(output) + inherited == revision['after']['maps'], 'Unexpected number of frozen additions')
    return output


def scoped_maps(revision, evidence_root, final_receipts, maps, builds, pins):
    legacy = read_pinned(*LEGACY_PROOF)
    observed = read_pinned(*LEGACY_EXTERNAL)['observedExternalSources']['8695676577']
    first, = [row for row in legacy['externalMaps'] if row['timely'] is True]
    original = '8695676577'
    require(first['matchId'] == original and first['readyAt'] == observed['readyAtUtc']
            and legacy['build'] == observed['serverBuild'], 'Legacy external history evidence differs')
    pins.update({path.name: sha for path, sha in (LEGACY_PROOF, LEGACY_EXTERNAL)})
    bindings = {**revision['featureSourceBindings'], original: {
        'targetSeriesKey': json.dumps(['opendota', legacy['seriesId']], separators=(',', ':')),
        'nativeSourceSeriesIds': [first['nativeSeriesId']], 'availableAt': first['readyAt'],
        'serverBuild': legacy['build'], 'sourceReceiptSha256': observed['opendotaSha256'],
    }}
    require(bindings.keys() == EXTERNAL_RECEIPTS.keys() and maps.keys().isdisjoint(bindings),
            'Scoped history sources differ from the frozen revision')
    scoped = {}
    for mid, binding in bindings.items():
        name = EXTERNAL_RECEIPTS[mid]
        path = (final_receipts if '/' not in name else evidence_root) / name
        raw = read_pinned(path, binding['sourceReceiptSha256'])
        start = raw['start_time']
        require(str(raw['match_id']) == mid and str(raw['series_id']) in binding['nativeSourceSeriesIds']
                and raw['lobby_type'] == 1 and type(raw['radiant_win']) is bool
                and type(start) is int and type(raw['duration']) is int and raw['duration'] > 0,
                'Pinned history receipt has different map facts')
        maps[mid] = dict(matchId=mid, seriesId=str(raw['series_id']), isPro=True, radiantWin=raw['radiant_win'],
                         startedAtUs=str(start * 10**6), completedAtUs=str((start + raw['duration']) * 10**6),
                         players=[dict(slot=p['player_slot'], heroId=p['hero_id'], kills=p['kills'])
                                  for p in raw['players']])
        builds[mid] = binding['serverBuild']
        keys = binding.get('targetSeriesKeys') or [binding['targetSeriesKey']]
        scoped[mid] = (set(keys), micros(binding['availableAt']))
        require(int(maps[mid]['completedAtUs']) <= scoped[mid][1], 'History processing precedes completion')
    return scoped


def validate_history(history, first, series, build, builds, clocks, scoped):
    cutoff = int(first['startedAtUs'])
    ids = set()
    for row in history:
        mid = row['matchId']
        require(mid not in ids and builds[mid] == build and row['isPro'] is True and row['seriesId']
                and row['seriesId'] != first['seriesId']
                and cutoff - 90 * DAY_US <= int(row['startedAtUs']) < int(row['completedAtUs']) < cutoff,
                'Duplicate, same-series or out-of-window history')
        if mid in scoped:
            keys, ready = scoped[mid]
            require(series in keys and ready < cutoff, 'Wrong series or cutoff for scoped history')
        else:
            require(mid in clocks and processed_before(clocks[mid], cutoff), 'Missing or late history clock')
        ids.add(mid)


def project_history(row):
    players = sorted(row['players'], key=lambda p: p['slot'])
    require([p['slot'] for p in players] == SLOTS
            and len({p['heroId'] for p in players}) == 10
            and all(type(p['heroId']) is int and p['heroId'] > 0 and
                    (p['kills'] is None or type(p['kills']) is int and 0 <= p['kills'] <= 32767) for p in players)
            and type(row['radiantWin']) is bool, 'Invalid historical draft or result')
    return dict(matchId=row['matchId'], radiantWin=row['radiantWin'],
                minutes=(int(row['completedAtUs']) - int(row['startedAtUs'])) / 60_000_000,
                heroes=[dict(heroId=p['heroId'], kills=p['kills'], side='radiant' if p['slot'] < 128 else 'dire')
                        for p in players])


def whole_maps(groups, membership, ids):
    selected = {}
    for key, group in groups.items():
        proof = membership.get(key, {})
        members = proof.get('sourceMapIds', ())
        if proof.get('status') == 'complete_map_list' and set(members) == set(group) and set(group) <= ids:
            selected[key] = members
    return selected


def profile_values(profiles, build, sides, catalogue):
    values = differences(profiles.get(build, {}), sides)
    if values is None or not all(catalogue.get(str(hero), {}).get('roles') for side in sides for hero in side):
        return None
    speed, distance = values
    tags = [[catalogue[str(hero)]['roles'] for hero in side] for side in sides]
    return [speed / 10, distance / 100, *(
        sum(role in roles for roles in tags[0]) - sum(role in roles for roles in tags[1])
        for role in PROFILE_FEATURES.values()
    )]


def window_counts(groups, membership, ids):
    whole = whole_maps(groups, membership, ids)
    return dict(maps=len(ids), wholeSeries=len(whole), mapsInWholeSeries=sum(map(len, whole.values())))


def series_gaps(groups, membership, prepared, whole):
    return [
        dict(seriesKey=key, archiveStatus=membership.get(key, {}).get('status', 'unverified'),
             eligibleMaps=[mid for mid in members if mid in prepared],
             missingMaps=[mid for mid in membership.get(key, {}).get('sourceMapIds', members)
                          if mid not in prepared])
        for key, members in sorted(groups.items())
        if key not in whole and any(mid in prepared for mid in members)
    ]


def build(evidence_root, final_receipts):
    revision = read_pinned(*REVISION)
    pins = {REVISION[0].name: REVISION[1], PINS.name: digest(PINS.read_bytes())}
    additions = collect_frozen_additions(revision, pins)
    _, _, context, _, builds, clocks, profiles, _, excluded = wallachia_cct_context()
    state, sources = context['state'], context['sources']
    maps, membership = dict(context['maps']), state['membership']
    require(revision['sourcePinsSha256'] == state['sourcePinsSha256'] == pins[PINS.name], 'Frozen sources differ')
    baseline = index(sources['h2']['rows'])
    require(revision['strictEligibleMaps'] == 0 and not sources['h2']['independentTest']
            and not sources['h2']['syntheticOnly'] and not sources['history']['syntheticOnly'],
            'Unexpected input scope')
    scoped = scoped_maps(revision, evidence_root, final_receipts, maps, builds, pins)
    exclusions = excluded | scoped.keys() | set(revision['excludedLateSource'])
    train = {mid for members in revision['series'].values() for mid in members}
    for key in {row['seriesKey'] for row in additions.values()}:
        require(verify_boundaries(sources['h2'], revision, revision['series'], target_series=key, source_ids=exclusions)
                == revision['independentBoundaries'], 'Frozen fold membership differs')
    pools = defaultdict(list)
    for mid, build in builds.items():
        if mid not in exclusions:
            pools[build].append(maps[mid])
    groups = {w: defaultdict(list) for w in WINDOWS}
    group_windows = {}
    for mid, row in baseline.items():
        w, key = row['nominalWindow'], row['seriesKey']
        if w in groups and row['pairedEligible']:
            require(key and group_windows.setdefault(key, w) == w, 'Paired series crosses development blocks')
            groups[w][key].append(mid)
    refs = [(micros(row['commit']['committer']['date']), row['sha']) for row in sources['refs']]
    floors = sources['floors']['sampleFloors']
    report, common, used = {}, [], {}
    for w, block in groups.items():
        target_groups = revision['series'] if w == 'train' else block
        target_count = sum(map(len, target_groups.values()))
        available, enriched, has_build = set(), {}, set()
        for key, members in sorted(target_groups.items()):
            ordered = sorted(members, key=lambda mid: (int(maps[mid]['startedAtUs']), mid))
            first = maps[ordered[0]]
            cutoff = int(first['startedAtUs'])
            for mid in ordered:
                target, h2 = maps[mid], baseline[mid]
                start = int(target['startedAtUs'])
                players = sorted(target['players'], key=lambda p: p['slot'])
                require(h2['nominalWindow'] == w and h2['seriesKey'] == key and h2['teamASide'] in ('radiant', 'dire')
                        and json.loads(key) == ['opendota', target['seriesId']]
                        and target['isPro'] is True and target['canonicalPatchId'] is None
                        and micros(h2['startedAt']) == start and set(h2['inputs']) == set(BASE_FEATURES)
                        and all(isfinite(v) for v in h2['inputs'].values())
                        and [p['slot'] for p in players] == SLOTS and len({p['heroId'] for p in players}) == 10,
                        'H2 input, side, split or target draft differs')
                frozen = additions.get(mid)
                build_id = builds.get(mid)
                if frozen:
                    require(build_id in (None, frozen['serverBuild']) and micros(frozen['featureHistoryCutoffAt']) == cutoff
                            and frozen['h2Inputs'] == h2['inputs'] and frozen['teamASide'] == h2['teamASide'],
                            'Frozen target inputs differ')
                    build_id = frozen['serverBuild']
                    history = [maps[hid] for hid in frozen['historyCoverage']['historyIds']]
                elif build_id:
                    history, _ = inspect_history(first, pools[build_id], clocks)
                else:
                    continue
                has_build.add(mid)
                validate_history(history, first, key, build_id, builds, clocks, scoped)
                seen = coverage(history, target)
                if frozen:
                    require(seen == frozen['historyCoverage'], 'Frozen history coverage differs')
                if not seen['covered']:
                    continue
                available.add(mid)
                sides = [[p['heroId'] for p in players[:5]], [p['heroId'] for p in players[5:]]]
                if h2['teamASide'] == 'dire':
                    sides.reverse()
                ref = next(sha for at, sha in refs if at < start)
                features = profile_values(profiles, build_id, sides, sources['cat-' + ref])
                if frozen:
                    require(features is not None and features[:2] == [frozen['profileInputs'][k] for k in PROFILE_ORDER[:2]],
                            'Exact frozen client profile differs')
                if features is None:
                    continue
                enriched[mid] = dict(matchId=mid, seriesKey=key, window=w, startedAt=h2['startedAt'],
                                     teamASide=h2['teamASide'], serverBuild=build_id, featureHistoryCutoffAtUs=str(cutoff),
                                     catalogueRevision=ref, teamA=sorted(sides[0]), teamB=sorted(sides[1]),
                                     historyIds=seen['historyIds'], h2=[h2['inputs'][k] for k in BASE_FEATURES],
                                     profiles=features)
        eligible = {mid for members in block.values() for mid in members}
        whole = whole_maps(target_groups, membership, enriched.keys())
        selection = sorted((enriched[mid] for members in whole.values() for mid in members),
                           key=lambda row: (row['startedAt'], row['matchId']))
        ids = {row['matchId'] for row in selection}
        if w == 'train':
            require(ids == train and whole == revision['series'], 'Frozen training maps lack a complete feature row')
        common.extend(selection)
        for hid in {hid for row in selection for hid in row['historyIds']}:
            if hid not in used:
                used[hid] = project_history(maps[hid])
        minimum = floors[FLOOR_KEYS[w]]
        series_minimum = floors['developmentTestSeries'] if w == 'development_test' else None
        report[w] = dict(h2Eligible=window_counts(block, membership, eligible), targetScopeMaps=target_count,
                         withBuild=len(has_build), h3=window_counts(target_groups, membership, available),
                         h3WithProfiles=window_counts(target_groups, membership, enriched.keys()),
                         common=dict(maps=len(ids), wholeSeries=len(whole)),
                         excludedSeries=series_gaps(target_groups, membership, enriched, whole),
                         minimumMaps=minimum,
                         missingMaps=max(0, minimum - len(ids)), minimumWholeSeries=series_minimum,
                         missingWholeSeries=None if series_minimum is None else max(0, series_minimum - len(whole)))
    output = subprocess.run(
        ['node', '--disable-warning=ExperimentalWarning', '--experimental-strip-types', str(BRIDGE)],
        input=canonical(dict(history=used, common=common, h2Order=BASE_FEATURES, profileOrder=PROFILE_ORDER)),
        capture_output=True, timeout=60, check=True,
    )
    tables = json.loads(output.stdout)
    require([row['matchId'] for row in tables['rows']] == [row['matchId'] for row in common], 'Input table changed cohort')
    pins.update({p.name: digest(p.read_bytes()) for p in (
        Path(__file__), BRIDGE, BRIDGE.with_name('draft-hero-context-feature.mts'),
        ROOT / 'packages/analytics/src/hero-pairs.ts',
        ROOT / 'packages/analytics/dist/hero-pairs.js',
    )})
    ready = all(not (section['missingMaps'] or section['missingWholeSeries']) for section in report.values())
    return dict(format='h3-common-development-input-tables-v1', scope='previously_exposed_development_only',
                inputs=pins, featureOrder=tables['orders'], windows=report,
                coverageStatus='check_label_balance' if ready else 'insufficient_development_coverage',
                rows=tables['rows'], strictEligibleMaps=0, providerRequests=0, labelBalanceChecked=False,
                trainingPerformed=False, independentTestPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('evidence_root', type=Path)
    parser.add_argument('final_receipts', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.evidence_root, args.final_receipts), indent=2, allow_nan=False))
