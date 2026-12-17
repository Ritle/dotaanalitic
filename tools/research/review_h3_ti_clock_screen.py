"""Reconcile the archived TI calibration series and screen pair history without replay downloads."""
import argparse
from collections import Counter
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, digest, index, load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_calibration_recovery import BRACKETS, inventory
from review_h3_1win_calibration import (
    PROTECTION, REPORT_SHA as PARENT, memberships, protected_splits,
)
from review_h3_1win_clock_screen import SIDES, add_clock, screen
from review_h3_birmingham_build import pair_coverage
from review_h3_ewc_1121211 import GUARD, PLAN
from review_h3_ewc_clocks import processed_before
from review_h3_late_pilot_builds import read_pinned
from review_h3_ti_calibration import LEAGUE
from review_h3_tier1_calibration import MANIFEST, observe, series_key

WORK = Path('.tools/h3-ti-clock-screen')
PEER = Path('.tools/pc2-check-1217-1632')
GUARD_SHA = 'b9a877087c131f05a3562a4f20d3bb6f1e1e5fe855e4e3409278126e6fde7b8d'
PEER_NAME = 'h3-pc2-ti-cross-event-after-clock-r1.json'
REPORT_SHA = '30733baba0e36be04296efb96cda46e8f0fc15ca9060b96a3a1fc97ee5dd3ca1'


def peer_inputs(plan):
    sha = plan['inputs'][PEER_NAME]
    review = read_pinned(PEER / (sha + '.json'), sha)
    clock_sha = review['mandatoryClockReportSha256']
    clock = read_pinned(PEER / (clock_sha + '.json'), clock_sha)
    require(str(review['providerLeagueId']) == str(clock['providerLeagueId']) == LEAGUE
            and review['valveOriginalSha256'] == BRACKETS[LEAGUE][1]
            and review['sourcePinsSha256'] == digest(PINS.read_bytes())
            and review['archiveDatesUsedForPlanningOnly'] is True, 'Different PC2 archive')
    return review, clock


def check_series(groups, bracket, maps, review, guard, plan):
    rows = {str(r['series_id']): r for r in bracket['series_infos']}
    seen = {r['seriesId']: r for r in review['checkedSeries']}
    ids = {mid for group in groups.values() for mid in group['maps']}
    known = guard['inventory']
    require(len(rows) == len(bracket['series_infos']) and seen.keys() == groups.keys()
            and len(groups) == review['wholeSeries'] and str(bracket['info']['league_id']) == LEAGUE
            and len(groups) == len(review['checkedSeries']) == plan['archiveCoverage']['tiWholeSeries']
            and len(ids) == sum(len(r['maps']) for r in groups.values()) == review['wholeMaps']
            and groups.keys() <= set(known['openDotaSeriesIds']) and ids <= set(known['mapIds']),
            'Unreviewed, missing or duplicate series or map')
    for sid, group in groups.items():
        games = group['maps']
        valve, proof = rows[sid], group['membership']
        require(proof['status'] == 'complete_map_list' and proof['bestOf'] in (3, 5)
                and proof['sourceMapIds'] == games == list(map(str, valve['match_ids']))
                and int(maps[games[0]]['startedAtUs']) == valve['start_time'] * 10**6
                and all(maps[k]['seriesId'] == sid for k in games), 'Different map order, format or cutoff')
        if 'pairsByMap' in seen[sid]:
            require(set(seen[sid]['pairsByMap']) == set(games), 'Different PC2 target drafts')


def archive_observations(src, maps, review, peer_clock, observed_at):
    files = read_pinned(*MANIFEST)['receipts']
    reports = {name: read_pinned(EVIDENCE / name, sha) for name, sha in files.items()
               if name.startswith('s3-04-h3-ti-')}
    headers, times = observe(src, reports)
    builds = {mid: headers[mid] for mid in maps.keys() & headers.keys()}
    clocks = {}

    def record(mid, row, origin):
        require(mid in maps and re.fullmatch('[a-f0-9]{64}', row['receiptSha256'])
                and row.get('fetchedAt') is not None, 'Unbound processing metadata')
        add_clock(clocks, maps, mid, row, origin, observed_at)

    for report in reports.values():
        for mid, row in report.get('historicalClocks', {}).items():
            record(mid, row, 'pc1')
        if 'historicalClock' in report:
            record(report['requiredSourceId'], report['historicalClock'], 'pc1')
    require(clocks.keys() == times.keys() & maps.keys()
            and all(builds[k] == b for k, b in review['journalBuildHints'].items()), 'Archive evidence changed')
    mid = peer_clock['mapId']
    require(maps[mid]['seriesId'] == str(peer_clock['sourceSeriesId']), 'Different mandatory source series')
    record(mid, peer_clock['observation'], 'pc2')
    for field, early in [('journalEarlierThanCutoffUs', True), ('journalLateAtLeastUs', False)]:
        for mid, cutoff in review[field].items():
            require(processed_before(clocks[mid], int(cutoff)) == early, 'PC2 time bound conflicts with source')
    return builds, clocks


def build_options(mid, maps, builds, windows, margin):
    # Client archive dates are only search hints. They can never establish a replay build.
    if mid in builds:
        return {builds[mid]}
    start = int(maps[mid]['startedAtUs'])
    pad = margin * 3600 * 10**6
    return {w['build'] for w in windows
            if w['startUs'] - pad <= start < w.get('endUs', 2**62) + pad}


def possible_pairs(maps, ids, builds, clocks, windows, margin):
    """Optimistic per-map search. All three pair types must fit one build on each target."""
    cutoff = int(maps[ids[0]]['startedAtUs'])
    sid = maps[ids[0]]['seriesId']
    options = {k: build_options(k, maps, builds, windows, margin) for k in maps}
    for t in ids:
        oldest = int(maps[t]['startedAtUs']) - 90 * 86400 * 10**6
        pairs = {k: pair_coverage([m], maps[t]) for k, m in maps.items()
                 if m['seriesId'] != sid and oldest <= int(m['startedAtUs'])
                 and int(m['completedAtUs']) < cutoff and options[k] & options[t]
                 and (k not in clocks or processed_before(clocks[k], cutoff))}
        if not any(all(any(b in options[k] and counts[tag] for k, counts in pairs.items()) for tag in SIDES)
                   for b in options[t]):
            return False
    return True


def confirmed_sources(maps, ids, builds, clocks):
    """Keep the per-map evidence for the positive control separate from the queue."""
    cutoff = int(maps[ids[0]]['startedAtUs'])
    result = {}
    for t in ids:
        target = maps[t]
        oldest = int(target['startedAtUs']) - 90 * 86400 * 10**6
        pairs = {k: pair_coverage([m], target) for k, m in maps.items()
                 if m['seriesId'] != target['seriesId'] and oldest <= int(m['startedAtUs'])
                 and int(m['completedAtUs']) < cutoff and builds.get(k) == builds[t]
                 and k in clocks and clocks[k]['fetchedAt'] and processed_before(clocks[k], cutoff)}
        result[t] = {tag: sorted(k for k in pairs if pairs[k][tag]) for tag in SIDES}
        require(all(result[t].values()), 'Missing earlier evidence on target build')
    return result


def assess(groups, maps, builds, clocks, splits, parent, windows, margins):
    taken = {s: {r['matchId'] for r in parent['rows'] if r['seriesKey'] == series_key(s)} for s in groups}
    previous = {s: memberships(splits, s, g['maps']) for s, g in groups.items()}
    available = {k: m for k, m in maps.items() if not previous[m['seriesId']]}
    decisions, confirmed, time_only = {}, [], []
    leads = {str(margin): [] for margin in margins}
    for sid, group in sorted(groups.items()):
        ids = group['maps']
        best_of = group['membership']['bestOf']
        # Reproduce historical coverage for comparison, never admit an earlier test as new calibration.
        raw = screen(maps, sid, ids, clocks, builds, best_of=best_of, require_build=True)
        if raw['status'] == 'ready_for_replay_review':
            confirmed.append(sid)
        elif screen(maps, sid, ids, clocks, builds, best_of=best_of)['status'] == 'ready_for_replay_review':
            time_only.append(sid)
        conflicts = previous[sid]
        if taken[sid] or conflicts:
            require(not taken[sid] or taken[sid] == set(ids), 'Incomplete previous admission')
            row = dict(leagueId=LEAGUE, mapIds=ids, cutoffAtUs=raw['cutoffAtUs'],
                       status='already_calibrated' if taken[sid] else 'previous_study', memberships=conflicts)
        else:
            row = screen(available, sid, ids, clocks, builds, best_of=best_of, require_build=True)
            if row['status'] == 'needs_metadata':
                for margin in margins:
                    if possible_pairs(available, ids, builds, clocks, windows, margin):
                        leads[str(margin)].append(sid)
        row.update(bestOf=best_of, archiveStatus=raw['status'],
                   missingTargetHeaders=[k for k in ids if k not in builds])
        if sid in confirmed:
            row['archiveSources'] = confirmed_sources(maps, ids, builds, clocks)
        decisions[sid] = row
    return dict(series=decisions, statusCounts=Counter(v['status'] for v in decisions.values()),
                archivedPairCoverage=confirmed, temporalMatchesWithoutBuildProof=time_only,
                possibleMetadataLeadsByMarginHours=leads,
                replayReviewIds=[s for s, v in decisions.items() if v['status'] == 'ready_for_replay_review'])


def build(provider=Path('../dotaanalitic/.tools')):
    plan = read_pinned(*PLAN)
    review, peer_clock = peer_inputs(plan)
    guard = read_pinned(WORK / 'guard.json', GUARD_SHA)
    parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', PARENT)
    require(guard['inventory'] == read_pinned(*GUARD)['inventory']
            and digest(''.join(guard['revisions']).encode()) == parent['guard']['revisionListSha256']
            and digest(canonical(guard['revisions']).rstrip()) == plan['exposure']['revisionListSha256']
            and plan['inputs']['pc1-1win-calibration.json'] == PARENT, 'Changed exposure or calibration')
    src = load_sources()
    require(not src['h2']['independentTest'] and not src['h2']['syntheticOnly'], 'Wrong H2 partition')
    paired, _ = inventory(src, provider, {})
    groups = {json.loads(key)[1]: group for key, group in paired.items() if group['leagueId'] == LEAGUE}
    src_maps = index(src['history']['maps'])
    maps = {}
    for group in groups.values():
        for mid in group['maps']:
            m = src_maps[mid]
            maps[mid] = dict(matchId=m['matchId'], seriesId=m['seriesId'], leagueId=LEAGUE, isPro=m['isPro'],
                             startedAtUs=m['startedAtUs'], completedAtUs=m['completedAtUs'],
                             players=[dict(slot=p['slot'], heroId=p['heroId']) for p in m['players']])
    path, sha = BRACKETS[LEAGUE]
    check_series(groups, read_pinned(provider / path, sha), maps, review, guard, plan)
    builds, clocks = archive_observations(src, maps, review, peer_clock, guard['observedAt'])
    splits = protected_splits(provider, src, {LEAGUE})
    margins = [plan['searchMethod'][k] for k in ('baseMarginHours', 'extendedMarginHours')]
    windows = review['clientBuildWindows']
    require(margins == [2, 8] and all(a['endUs'] == b['startUs'] > a['startUs'] for a, b in zip(windows, windows[1:]))
            and all(w['startUs'] == min(micros(w[k]['at']) for k in ('mirror', 'steamTracking')) for w in windows),
            'Changed planning hints')
    result = assess(groups, maps, builds, clocks, splits, parent, windows, margins)
    require({s for s, row in result['series'].items() if row['status'] == 'already_calibrated'}
            == {r['seriesId'] for r in review['checkedSeries'] if r['status'] == 'accepted'},
            'PC2 and current calibration differ')
    return dict(format='h3-archive-clock-screen-v1', scope='retrospective_ti_replay_planning_only',
                **result, historyRows=len(maps), verifiedBuilds=builds, processing=clocks,
                inputs=dict(pc2Plan=PLAN[1], pc2Screen=plan['inputs'][PEER_NAME],
                            pc2Clock=review['mandatoryClockReportSha256'], sourcePins=review['sourcePinsSha256'],
                            bracket=sha, manifest=MANIFEST[1], protection=PROTECTION, parent=PARENT,
                            exposure=GUARD_SHA, observedAt=guard['observedAt'], revisions=len(guard['revisions'])),
                verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0, remainingMaps=parent['remainingMaps'],
                liveIndependentClaimsVerified=False, targetOutcomesIncluded=False, scoringPerformed=False,
                trainingPerformed=False, independentEvaluation=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected TI screen revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(statusCounts=result['statusCounts'], sha256=REPORT_SHA)))
