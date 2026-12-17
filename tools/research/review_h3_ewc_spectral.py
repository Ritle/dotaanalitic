"""Compare provisional EPL drafts to the EWC archive without registering maps or outcomes."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_1127423 import metadata
from review_h3_late_pilot_builds import read_pinned
import review_h3_1win_spectral as spectral
import review_h3_calendar_coverage as calendar
import review_h3_ewc_clock_screen as ewc
import review_h3_joint_calendar as joint

WORK = Path('.tools/h3-ewc-spectral')
LEAGUE = '18866'
GUARD = 'fbf0eacc32cb02ff61a5030796e7fc4bd2a7bb5cc8d44f413caa93b28201ed9c'
INDEX = '7a9f0c1a07cd961736584b1bf852bb27e7dfdbac01a907d300ef94f39986214b'
LOOKUP = '0caa69d2f89e28de100c97670b897815143a8c44b9859a0be14b50103e0765de'
BATCHES = [
    '8ded2e7946f17921ff6df026edf872c86f1be6f7496900f4a754d3c387b1e5e5',
    '035948aa391e91df80ba7c81e8de51c253f99435fed642a39c7cf0a4b64b1aae',
    'af7c0a3e301d4c3bd77ea82e462f651f9269c085aafb7c029c0f3fd9713ab871',
    'd862685dbb3c109702c8eb533e4c93eadcd15c9acd99eb1aafe8f4e2874edf6e',
]
LOCATORS = '8157737a95c48f48906b47c743d2b001fb20747301e5ac816c2b629ad550b7ab'
SELECTED = '2026-12-17T22:19:07Z'
REPORT_SHA = '0a011a40105c800659b2e8437ea7195b60d9ebe5b0f212a78a46f6439d787700'


def inventory(provider, archive, known):
    page = read_pinned(calendar.WORK/'calendar.json', calendar.PAGE_SHA)
    _, games = calendar.calendar(calendar.explorer_rows(page, calendar.query()))
    pin = read_pinned(*calendar.MANIFEST)['receipts'][calendar.SUMMER]
    editions = read_pinned(calendar.CACHE/calendar.SUMMER, pin)['editions']
    frozen = read_pinned(EVIDENCE/'s3-04-h3-calendar-coverage.json', calendar.REPORT_SHA)
    require(calendar.secondary_index(editions, games) == frozen['secondaryByFinish'], 'Changed Spectral groups')
    groups, leads = {}, {}
    for g in editions[LEAGUE]['observedGroups']:
        sid, ids = g['seriesId'], g['mapIds']
        require(sid not in groups and sid != ewc.ASSIGNED and ids and
                '2026-07-07' <= g['dateFrom'] <= g['dateThrough'] <= '2026-07-12', 'Changed EPL series')
        groups[sid] = ids
        for k in ids:
            require(k not in games and k not in leads, 'Known or duplicated EPL map')
            leads[k] = (LEAGUE, sid, g['dateFrom'], g['dateThrough'])
    require(len(leads) == 36 and len(groups) == 15 and not set(leads).intersection(known['mapIds'])
            and not set(groups).intersection(known['openDotaSeriesIds']), 'Review EPL exposure')
    targets = {s: r for s, r in archive['series'].items()
               if r['status'] in {'needs_metadata', 'draft_gap', 'processing_gap', 'build_or_processing_gap'}}
    require(len(targets) == 42 and ewc.ASSIGNED not in targets and
            all(r['leagueId'] == ewc.LEAGUE and ewc.exposed(known, s, r['mapIds']) for s, r in targets.items()),
            'Changed EWC scope')
    splits = ewc.protected_splits(provider, load_sources(), {LEAGUE, ewc.LEAGUE})
    baseline = read_pinned(EVIDENCE/'s3-04-h3-1win-calibration.json', ewc.PARENT)['rows']
    splits['calibration'] = ({r['matchId'] for r in baseline}, {r['seriesKey'] for r in baseline})
    spectral.check_groups(groups, games, splits)
    spectral.check_groups({s: r['mapIds'] for s, r in targets.items()}, games, splits)
    return leads, groups, games, targets, pin


def early_hints(pool, builds):
    """Bound the search for July 7–9 by the first/last observed replay starts per build."""
    hints = []
    for build in ('6852', '6854'):
        starts = [int(pool[k]['startedAtUs']) for k, b in builds.items() if b == build]
        require(starts, 'Early build has no observed header')
        hints.append(dict(build=build, startUs=min(starts), endUs=max(starts)+1))
    return hints


def matching_pairs(source, target, kind):
    if kind != 'opposing':
        return spectral.shared_pairs(source, target, kind)
    # Keep target Radiant -> Dire orientation even when history had the opposite sides.
    sides = {p['heroId']: p['slot'] >= 128 for p in source['players']}
    matches = sorted([a['heroId'], b['heroId']] for a in target['players'] for b in target['players']
                     if a['slot'] < 128 <= b['slot'] and a['heroId'] in sides and b['heroId'] in sides
                     and sides[a['heroId']] != sides[b['heroId']])
    require(len(matches) == joint.pair_coverage([source], target)[kind], 'Unexpected opposing pairs')
    return matches


def compare_map(target, cutoff, maps, options, clocks, extra):
    """Count gaps on one build at a time. Discard coincidental hits on already covered pairs."""
    require(cutoff <= int(target['startedAtUs']), 'Invalid series start')
    choices = joint.alternatives(target, cutoff, maps, options, clocks, extra)
    before = min(len(v['archiveGaps']) for v in choices.values())
    after = min(len(v['remaining']) for v in choices.values())
    best = {}
    if after < before:
        for build, item in choices.items():
            if len(item['remaining']) != after:
                continue
            gaps = set(item['archiveGaps'])
            hits = {k: {tag: matching_pairs(maps[k], target, tag) for tag in sorted(gaps.intersection(tags))}
                    for k, tags in item['externalMatches'].items()
                    if gaps.intersection(tags)}
            best[build] = dict(epl=hits, remaining=item['remaining'])
    return dict(before=before, after=after, leadsByBuild=best,
                commonGaps=sorted(set.intersection(*(set(v['remaining']) for v in choices.values()))))


def compare_series(row, maps, options, clocks, extra):
    ids, cutoff = row['mapIds'], int(row['cutoffAtUs'])
    require(cutoff == int(maps[ids[0]]['startedAtUs']) and all(k in clocks for k in extra),
            'Missing EPL clock or wrong cutoff')
    decisions = {k: compare_map(maps[k], cutoff, maps, options, clocks, extra) for k in ids}
    return dict(mapIds=ids, cutoffAtUs=str(cutoff),
                before=sum(v['before'] for v in decisions.values()), after=sum(v['after'] for v in decisions.values()),
                remainingOnEveryBuild={k: v['commonGaps'] for k, v in decisions.items() if v['commonGaps']},
                improvements={k: v for k, v in decisions.items() if v['after'] < v['before']})


def audit(targets, pool, extra, archive, hints, margin):
    require(pool.keys().isdisjoint(extra) and all(m['isPro'] is None and m['serverBuild'] is None
            for m in extra.values()), 'Mixing provisional and verified sources')
    maps = {**pool, **extra}
    clocks = {**archive['processing'], **extra}
    builds = archive['verifiedBuilds']
    options = {k: ewc.build_options(k, maps, builds, hints, margin) for k in maps}
    result, leads = {}, set()
    for sid, row in targets.items():
        ids = row['mapIds']
        case = compare_series(row, maps, options, clocks, extra)
        require(case['before'] > 0 and
                (case['after'] == 0) == ewc.possible_pairs(maps, ids, builds, clocks, hints, margin),
                'Unexpected whole-series coverage')
        for change in case['improvements'].values():
            for option in change['leadsByBuild'].values():
                leads.update(option['epl'])
        result[sid] = case
    return dict(minimumGapsBefore=sum(v['before'] for v in result.values()),
                minimumGapsWithEpl=sum(v['after'] for v in result.values()),
                improvedSeries=sorted(s for s, v in result.items() if v['after'] < v['before']),
                wholeSeriesLeads=sorted(s for s, v in result.items() if v['after'] == 0),
                candidateIds=sorted(leads), series=result)


def build(provider=Path('../dotaanalitic/.tools')):
    guard = read_pinned(WORK/'guard.json', GUARD)
    previous = read_pinned(spectral.WORK/'guard.json', spectral.GUARD)
    observed = micros(guard['observedAt'])
    require(guard['inventory'] == previous['inventory'] and guard['revisions'] == previous['revisions']
            and micros(spectral.SELECTED) < observed < micros(SELECTED), 'Recheck exposure')
    archive, pool, windows = ewc.reconstruct(provider)
    require(fingerprint(archive) == ewc.REPORT_SHA, 'Changed EWC archive')
    leads, groups, games, targets, pin = inventory(provider, archive, guard['inventory'])
    start = spectral.check_absence(sorted(leads), observed, work=WORK, lookup_sha=LOOKUP,
                                   index_sha=INDEX, selected=SELECTED)
    extra, lower = spectral.drafts(leads, groups, games, start, work=WORK, batches=BATCHES, selected=SELECTED)
    early = early_hints(pool, archive['verifiedBuilds'])
    method = read_pinned(*ewc.PLAN)['searchMethod']
    margins = [method[key] for key in ('baseMarginHours', 'extendedMarginHours')]
    results = {str(h): audit(targets, pool, extra, archive, early+windows, h) for h in margins}
    candidates = sorted({mid for r in results.values() for mid in r['candidateIds']})
    receipt = read_pinned(WORK/'locators.json', LOCATORS)
    require(candidates and lower <= micros(receipt['fetchedAt']), 'Invalid locator order')
    metadata(receipt, candidates, extra, discovery=True, selected=SELECTED)
    sources = {k: dict(**{key: v for key, v in m.items() if key != 'players'},
                       draftSha256=fingerprint(m['players']),
                       replayLocatorAvailable=False if k in candidates else None) for k, m in extra.items()}
    return dict(format='h3-ewc-spectral-draft-audit-v1', scope='unregistered_draft_lookup_only',
                selectedAt=SELECTED, exposureObservedAt=guard['observedAt'], revisions=len(guard['revisions']),
                sourceLeagueId=LEAGUE, targetLeagueId=ewc.LEAGUE, sourceGroups=len(groups),
                targetSeries=len(targets), targetMaps=sum(len(r['mapIds']) for r in targets.values()),
                sourceMaps=sources, stratzDrafts=len(extra), openDotaRows=0, sharedMapEntries=0,
                earlyReplayStartHints=early, archiveDatesUsedForPlanningOnly=True, byMarginHours=results,
                candidates=candidates, inputs=dict(ewc=ewc.REPORT_SHA, calendar=calendar.REPORT_SHA,
                    plan=ewc.PLAN[1], spectral=pin, guard=GUARD, explorer=LOOKUP, registryIndex=INDEX,
                    stratz=BATCHES, locatorChecks=LOCATORS),
                registeredMaps=0, queueChanged=False, verifiedCommon=archive['verifiedCommon'],
                calibrationMapsAdded=0, remainingMaps=archive['remainingMaps'], trainingPerformed=False,
                independentEvaluation=False, targetOutcomesIncluded=False, scoringPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(drafts=result['stratzDrafts'], candidates=len(result['candidates']), sha256=REPORT_SHA)))
