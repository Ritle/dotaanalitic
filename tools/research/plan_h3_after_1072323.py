"""Recompute the H3 training queue after admitting Wallachia 7 series 1072323."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from freeze_h3_1072323_training_revision import PARENT, SERIES_KEY
from plan_h3_after_1065960 import audit_queue
from plan_h3_after_1088795 import verify_boundaries, wallachia8_context
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_8719282248 import QUEUE, ROOT, TARGETS, pairs, utc
from review_h3_wallachia7_cross_event_6719 import DRAFT_SHA, EPL_MAPS, INDEX_SHA, inventory


REVISION = (
    ROOT / 'docs/evidence/s3-04-h3-wallachia7-1072323-training-revision.json',
    '299fe0d17a13e3c61387918a37cbf2c51111d28c9e846ac06619829506ce931c',
)
FOLLOW_UP_SERIES = '1072296'


def pair_candidates(entries, drafts, target, cutoff, scoped_source_ids):
    needed = pairs(target, False)
    candidates = []
    for mid, players in sorted(drafts.items()):
        entry = entries[mid]
        completed = entry['start_time'] + entry['duration']
        if completed >= cutoff or mid in scoped_source_ids:
            continue
        matching = needed & (pairs({'players': players}, False) | pairs({'players': players}, True))
        if matching:
            candidates.append(dict(matchId=mid, providerLeagueId=entry['leagueid'],
                                   leagueName=entry['league_name'].strip(), openDotaTier=entry['tier'],
                                   completedAt=utc(completed), radiantAllyPairs=sorted(matching)))
    return candidates


def scan_follow_up(archive_root, context, exact, scoped_source_ids):
    series, = [row for row in exact['partlyCovered'] if row['seriesId'] == FOLLOW_UP_SERIES]
    target_id, = [mid for mid, history in zip(series['targetIds'], series['allVerifiedLeagues'], strict=True)
                  if not history['covered'] and history['pairs']['radiantAlly'] == 0
                  and history['pairs']['direAlly'] and history['pairs']['opposing'] and all(history['heroesWithKills'])]
    cutoff_us = int(series['cutoffAtUs'])
    entries, drafts = inventory(archive_root, context['maps'], index(context['sources']['meta']))
    candidates = pair_candidates(entries, drafts, context['maps'][target_id], cutoff_us // 10**6, scoped_source_ids)
    return dict(seriesId=FOLLOW_UP_SERIES, targetId=target_id, build=series['build'],
                needed='radiantAlly', cutoffAt=utc(cutoff_us // 10**6), archiveIndexSha256=INDEX_SHA,
                archiveDraftsSha256=DRAFT_SHA, externalDraftsChecked=len(drafts),
                candidates=candidates, status='pair_matches_only')


def wallachia7_context():
    parent, context, rows, builds, clocks, profiles, intervals = wallachia8_context()
    revision = read_pinned(*REVISION)
    previous_queue = read_pinned(*QUEUE)
    source_ids = set(EPL_MAPS)
    state, sources = context['state'], context['sources']
    series = revision['series']
    require(digest((json.dumps(parent, indent=2, allow_nan=False) + '\n').encode()) == PARENT[1]
            and revision['inputs'][PARENT[0].name] == previous_queue['trainingRevisionSha256'] == PARENT[1]
            and revision['sourcePinsSha256'] == previous_queue['sourcePinsSha256'] == state['sourcePinsSha256']
            and revision['strictEligibleMaps'] == 0, 'Training revision or frozen sources differ')
    require(series == {**parent['series'], SERIES_KEY: list(TARGETS)}
            and state['membership'][SERIES_KEY]['status'] == 'complete_map_list'
            and state['membership'][SERIES_KEY]['sourceMapIds'] == series[SERIES_KEY],
            'Wallachia training membership differs')
    require(verify_boundaries(sources['h2'], parent, series, target_series=SERIES_KEY, source_ids=source_ids)
            == revision['independentBoundaries'], 'Training boundaries differ from the frozen revision')
    require(source_ids.isdisjoint(context['maps']) and source_ids.isdisjoint(builds)
            and source_ids.isdisjoint(clocks), 'Scoped EPL history entered the shared archive')
    rows = {**rows, **{mid: {**rows[mid], 'complete': True} for mid in TARGETS}}
    totals = training_whole_series(state, rows)
    require(set(totals['series']) == set(series)
            and {key: totals[key] for key in ('maps', 'wholeSeries')} == revision['after'],
            'Queue baseline differs from the frozen revision')
    return revision, previous_queue, context, rows, builds, clocks, profiles, intervals


def build(archive_root):
    revision, previous_queue, context, rows, builds, clocks, profiles, intervals = wallachia7_context()
    source_ids = set(EPL_MAPS)
    queue = audit_queue(archive_root, context, rows, builds, clocks, profiles, intervals, revision['after']['wholeSeries'])
    require(queue['exact']['observedSeries'] == previous_queue['exact']['observedSeries'],
            'Training series denominator differs from the previous queue')
    return dict(format='h3-after-1072323-archive-plan-v1', scope='exposed_development_only', window='train',
                inputs={path.name: sha for path, sha in (PARENT, REVISION, QUEUE)},
                trainingRevisionSha256=REVISION[1], sourcePinsSha256=revision['sourcePinsSha256'],
                trainingWholeSeries=revision['after'], **queue,
                externalPairScan=scan_follow_up(archive_root, context, queue['exact'], source_ids),
                excludedFromSharedHistory=sorted(source_ids), providerRequests=0, strictEligibleMaps=0,
                trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root), indent=2, allow_nan=False))
