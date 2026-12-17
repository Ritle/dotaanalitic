"""Screen 1win BO3 drafts against archived processing clocks before collecting replays."""
import argparse
from collections import Counter
import json
from pathlib import Path

import review_h3_1win_1127423 as recent
import review_h3_1win_1127656 as previous
from audit_h3_expansion import load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest, require
from review_h3_1win_calibration import BRACKET, LEAGUE, check_protected_groups
from review_h3_birmingham_build import pair_coverage
from review_h3_ewc_clocks import processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned

WORK = Path('.tools/h3-1win-clock-screen')
LOOKUP = 'd6cdbd16e2913b1f782da34701548b1414a691b9c0cb2c57707a428f7383e766'
SUPPLEMENT = '43ca90bca8ed2c61ad80cc7dd60b5db2b470037c011d47443bd598345c37b409'
SIDES = ('radiantAlly', 'direAlly', 'opposing')
REPORT_SHA = 'a62ef602d57398b9e871331c1fe9196c380573da7badc823b4d396db57b721cf'


def add_clock(store, pool, mid, record, source, observed_at):
    """Report publication bounds a capture but cannot replace an absent fetch time."""
    m = pool[mid]
    end = int(m['completedAtUs'])
    times = {key: record[key] for key in ('parsedDateTime', 'statsDateTime')}
    fetched = record.get('fetchedAt')
    upper = micros(observed_at)
    if fetched is not None:
        require(micros(fetched) <= upper, 'Receipt is newer than its evidence')
        upper = micros(fetched)
    require(all(type(t) is int and end <= t * 10**6 <= upper for t in times.values()),
            'Unknown or impossible processing clock')
    require(record.get('completedAtUs', end) == end and str(record.get('leagueId', m['leagueId'])) == m['leagueId'],
            'Different historical map')
    entry = dict(completedAtUs=m['completedAtUs'], leagueId=m['leagueId'], seriesId=m['seriesId'],
                 **times, fetchedAt=fetched, source=source)
    require(store.setdefault(mid, entry) == entry, 'Conflicting clock evidence requires review')


def check_draft(m, mid):
    require(m['matchId'] == mid and m['isPro'] is True and m['seriesId'] and m['seriesId'] != '0'
            and 0 < int(m['startedAtUs']) < int(m['completedAtUs'])
            and sorted(p['slot'] for p in m['players']) == SLOTS
            and all(type(p['heroId']) is int and p['heroId'] > 0 for p in m['players'])
            and len({p['heroId'] for p in m['players']}) == 10, 'Invalid professional draft')


def screen(pool, sid, ids, clocks, builds, *, best_of=3, require_build=False, include_gaps=False):
    """A missing mandatory pair anywhere defers the whole series, never just one map."""
    require(best_of in (2, 3, 5) and best_of // 2 < len(ids) <= best_of and len(ids) == len(set(ids))
            and set(ids) == {k for k, m in pool.items() if m['seriesId'] == sid}, 'Partial best-of series')
    for mid, m in pool.items():
        check_draft(m, mid)
    league = pool[ids[0]]['leagueId']
    cutoff = int(pool[ids[0]]['startedAtUs'])
    require(all(pool[t]['leagueId'] == league for t in ids)
            and all(int(pool[a]['completedAtUs']) < int(pool[b]['startedAtUs']) for a, b in zip(ids, ids[1:])),
            'Invalid series timing or league')
    history = {k: m for k, m in pool.items() if m['seriesId'] != sid and int(m['completedAtUs']) < cutoff}
    gaps = []
    for t in ids:
        oldest = int(pool[t]['startedAtUs']) - 90 * 86400 * 10**6
        pairs = {k: pair_coverage([m], pool[t]) for k, m in history.items() if int(m['startedAtUs']) >= oldest}
        for kind in SIDES:
            found = sorted(k for k in pairs if pairs[k][kind])
            different, late, unknown, timely = [], [], [], []
            for mid in found:
                clock = clocks.get(mid)
                if builds.get(t) and builds.get(mid) and builds[mid] != builds[t]:
                    different.append(mid)
                elif clock is None:
                    unknown.append(mid)
                elif not processed_before(clock, cutoff):
                    late.append(mid)
                elif clock['fetchedAt'] is None or (require_build and (not builds.get(t) or not builds.get(mid))):
                    unknown.append(mid)
                else:
                    timely.append(mid)
            if timely:
                continue
            status = ('draft_gap' if not found else 'needs_metadata' if unknown else
                      'build_or_processing_gap' if different else 'processing_gap')
            gaps.append(dict(mapId=t, kind=kind, status=status, differentBuild=different,
                             late=late, unverified=unknown))
    # Prefer a conclusive gap. Otherwise ask for the smallest remaining set of metadata.
    priority = ('draft_gap', 'processing_gap', 'build_or_processing_gap', 'needs_metadata')
    first = min(gaps, key=lambda g: (priority.index(g['status']), len(g['unverified']), len(g['late'])),
                default=None)
    result = dict(leagueId=league, mapIds=ids, cutoffAtUs=str(cutoff), earlierMaps=len(history),
                  status=first['status'] if first else 'ready_for_replay_review', firstGap=first)
    if include_gaps:
        result['gaps'] = gaps
    return result


def peer_clocks(pool, lookup, store):
    reports = [lookup['report'], *lookup['extra']]
    evidence = {}
    for item in reports:
        sha = item['sha256']
        packet = read_pinned(Path('.tools/pc2-check-1217-1632') / (sha + '.json'), sha)
        require(packet['format'] == item['reportFormat']
                and micros(item['publishedAt']) <= micros(lookup['observedAt']), 'Unverified peer report')
        evidence[item['name']] = (packet, item['publishedAt'])
    pilot, published = evidence['h3-pc2-tier1-1win-playoffs-r1.json']
    pins = []
    for mid, row in pilot['priorClockEvidence'].items():
        pins.extend([row['receiptSha256'], pilot['inputs'][f'stratz-{mid}.json']])
        require(pool[mid]['leagueId'] == str(pilot['officialLeagueId']), 'Unbound playoff clock')
        times = dict(parsedDateTime=micros(row['parsedUtc']) // 10**6, statsDateTime=micros(row['statsUtc']) // 10**6)
        add_clock(store, pool, mid, times, 'pc2_playoffs', published)
    packet, published = evidence['h3-pc2-1win-1127050-readiness-r1.json']
    pins.extend(packet['evidenceHashes'][name] for name in (
        'h3-all-clocks.json', 'stratz-candidate-clocks.json', 'stratz-replacement-clocks.json'))
    for mid, row in packet['h3']['candidateClocks'].items():
        if mid in pool:
            add_clock(store, pool, mid, row, 'pc2_1127050', published)
    packet, published = evidence['h3-pc2-asgard-aug02-03-r1.json']
    for mid, row in packet['lateClockEvidence'].items():
        pins.append(packet['inputs'][f'asgard-aug02-03/stratz-{mid}.json'])
        if mid in pool:
            add_clock(store, pool, mid, row, 'pc2_cross_event', published)
    require(sorted(pins) == sorted(lookup['pins']) and lookup['rows'] == [], 'Recheck underlying PC2 receipts')
    return reports


def archived_clocks(pool, old, last, lookup):
    store = {}
    reports = peer_clocks(pool, lookup, store)
    observed = lookup['observedAt']
    for name in ('clocks.json', 'alternatives.json'):
        receipt = recent.receipt(name)
        mids = [k[1:] for k in json.loads(receipt['body'])['data']]
        for mid, clock in recent.metadata(receipt, mids, pool).items():
            require(all(clock[k] == last['processing'][mid][k] for k in clock), 'Different PC1 receipt')
            add_clock(store, pool, mid, dict(clock, fetchedAt=receipt['fetchedAt']), 'pc1_1127423', observed)
    for mid, row in {**old['requiredDonors'], **old['necessaryPairGap']['matches']}.items():
        if row['reason'] == 'processed_too_late':
            add_clock(store, pool, mid, row, 'pc1_1127656', observed)
    require(all(all(store[k][field] == v[field] for field in ('parsedDateTime', 'statsDateTime'))
                for k, v in last['processing'].items()), 'Archive disagrees with prior review')
    return store, reports


def verify_targets(provider, pool, inventory):
    parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', previous.PARENT)
    frozen = {r['matchId'] for r in parent['rows']}
    bracket = read_pinned(Path('.tools/h3-1win-20009') / BRACKET[0], BRACKET[1])
    require(str(bracket['info']['league_id']) == LEAGUE, 'Different tournament')
    groups = {}
    for row in bracket['series_infos']:
        ids = [str(mid) for mid in row['match_ids']]
        sid = str(row['series_id'])
        if (row['series_type'] != 1 or not ids or not set(ids) <= pool.keys() or frozen.intersection(ids)
                or sid not in inventory['openDotaSeriesIds'] or not set(ids) <= set(inventory['mapIds'])):
            continue
        check = source_membership(bracket, ids, sid, check_score=True)
        require(check['status'] == 'complete_map_list' and check['sourceMapIds'] == ids and check['bestOf'] == 3
                and all(pool[k]['leagueId'] == LEAGUE for k in ids)
                and row['start_time'] * 10**6 == int(pool[ids[0]]['startedAtUs']), 'Unverified BO3')
        groups[sid] = ids
    check_protected_groups(provider, parent, load_sources(), groups)
    return groups, parent


def build(provider=Path('../dotaanalitic/.tools')):
    lookup = read_pinned(WORK / 'lookup-all.json', LOOKUP)
    old = read_pinned(EVIDENCE / 's3-04-h3-1win-1127656-readiness.json', previous.REPORT_SHA)
    last = read_pinned(EVIDENCE / 's3-04-h3-1win-1127423-readiness.json', recent.REPORT_SHA)
    guard = recent.receipt('guard.json')
    pool = previous.checked_page(previous.receipt('prior-96h.json'))
    require(guard['maps'] == sorted(pool) and guard['inventory'] == read_pinned(*previous.GUARD)['inventory'],
            'Unverified archive inventory')
    clocks, reports = archived_clocks(pool, old, last, lookup)
    # The original page excludes 1127656. Restore only its two already reviewed drafts.
    archive = read_pinned(provider / 'bo3-fresh-final/readback-s3-09-bo3-fresh-history-sources.json', previous.EXPLORER)
    page, = [v for v in archive['explorer'].values() if v['sha256'] == old['inputs']['archivedPage']]
    require(previous.digest(page['body'].encode()) == page['sha256'], 'Different final archive')
    for mid in previous.IDS:
        row, = [r for r in json.loads(page['body'])['rows'] if r['id'] == mid]
        m, build_id, _ = previous.observed(mid, row, pool)
        require(build_id == old['targetBuild'] and mid not in pool, 'Unexpected target build')
        pool[mid] = m
    groups, parent = verify_targets(provider, pool, guard['inventory'])
    builds = {mid: row['build'] for mid, row in old['necessaryPairGap']['matches'].items()}
    builds.update(last['requiredDonorBuilds'])
    for report in (old, last):
        builds.update(dict.fromkeys(report['mapIds'], report['targetBuild']))

    # Never plan metadata requests for an already-deferred series.
    initial = {sid: screen(pool, sid, ids, clocks, builds) for sid, ids in groups.items()}
    needed = sorted({mid for row in initial.values() if row['status'] == 'needs_metadata'
                     for mid in row['firstGap']['unverified']})
    require(needed and not set(needed).intersection(clocks), 'Changed metadata plan')
    check_protected_groups(provider, parent, load_sources(), {
        sid: [k for k, m in pool.items() if m['seriesId'] == sid] for sid in {pool[k]['seriesId'] for k in needed}})
    extra = read_pinned(WORK / 'screen-clocks.json', SUPPLEMENT)
    for mid, clock in recent.metadata(extra, needed, pool, selected=lookup['observedAt']).items():
        add_clock(clocks, pool, mid, dict(clock, fetchedAt=extra['fetchedAt']), 'pc1_supplement', lookup['observedAt'])
    decisions = {sid: screen(pool, sid, ids, clocks, builds) for sid, ids in groups.items()}
    return dict(format='h3-archive-clock-screen-v1', scope='retrospective_1win_bo3_replay_planning_only',
                fromInclusiveUs=last['explorer']['fromInclusiveUs'], untilExclusiveUs=old['cutoffAtUs'],
                historyRows=len(guard['maps']), archiveStatus=Counter(v['status'] for v in initial.values()),
                requestedClockIds=needed, processing=clocks, series=decisions,
                buildOnly={mid: dict(build=builds[mid], completedAtUs=pool[mid]['completedAtUs'],
                                     parsedDateTime=None, statsDateTime=None, fetchedAt=None)
                           for mid in old['necessaryPairGap']['matches'] if mid not in clocks},
                statusCounts=Counter(v['status'] for v in decisions.values()),
                inputs=dict(pc2Reports=reports, priorReviews=[previous.REPORT_SHA, recent.REPORT_SHA],
                            providerSupplement=SUPPLEMENT, sourceLookup=LOOKUP,
                            archiveReceiptPinsChecked=len(lookup['pins']), archiveReceiptPinsFound=len(lookup['rows']),
                            checkedAt=lookup['observedAt']),
                verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0, remainingMaps=parent['remainingMaps'],
                liveIndependentClaimsVerified=False, targetOutcomesIncluded=False, scoringPerformed=False,
                trainingPerformed=False, independentEvaluation=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(digest(result) == REPORT_SHA, 'Unexpected screen revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(statusCounts=result['statusCounts'], sha256=REPORT_SHA)))
