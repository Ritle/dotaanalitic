"""Extend the H3 request queue to the exposed DreamLeague 29 and EWC development windows."""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_bracket_requests import FIRST, covered_map_count, scheduled_requests
from plan_h3_series_requests import BASE, EVENTS, LATEST, observations_through_dreamleague, rank_events
from review_h3_birmingham_6726 import CLIENT, PLAN, SECOND, client_index
from review_h3_birmingham_build import archived_replay_url
from review_h3_birmingham_evening import QUEUE
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia_three_series import EVENING


LAST = ('docs/evidence/s3-04-h3-wallachia-three-series.json',
        'dd4e6a4d31e0c2691465dd32a35531abfae41ed4aed181c9c1da3e0520ae6f21')
REPORT = Path('docs/evidence/s3-04-h3-validation-calibration-queue.json')
LEAGUES = {'validation': '19696', 'calibration': '19785'}
BRACKETS = {
    '19696': '.tools/h2-membership-valve-20261123/19696.json',
    '19785': '.tools/h3-gqueue-brackets/19785.json',
}


def plan(archive_root):
    pins = (BASE, EVENTS, LATEST, FIRST, SECOND, QUEUE, EVENING, LAST, PLAN, CLIENT)

    def private_path(path):
        return archive_root.joinpath(*Path(path).parts[1:]) if path.startswith('.tools/') else path

    base, catalogue, *reports, previous, client = [read_pinned(private_path(p), sha) for p, sha in pins]
    latest = reports[-1]
    sources = load_sources(archive_root)
    require(digest(PINS.read_bytes()) == latest['sourcePinsSha256'] == base['sourcePinsSha256'], 'Corpus changed')
    sources['matchingBirminghamIndices'] = {'6726': client_index(client, sources['birmSource']['indices']['6725'])}
    builds, clocks = observations_through_dreamleague(sources, *reports)
    audit, rows = audit_rows(sources, builds, clocks)
    require({w: v['complete'] for w, v in audit['windows'].items()}
            == {w: v['after'] for w, v in latest['windows'].items()}, 'Latest coverage changed')

    inputs = dict(pins)
    archives = {}
    for league, path in BRACKETS.items():
        inputs[path] = previous['inputs'][path]
        archives[league] = read_pinned(private_path(path), inputs[path])
        require(str(archives[league]['info']['league_id']) == league, 'Unexpected Valve league')
    league_ids = {row['leagueId']: row['providerLeagueId'] for row in catalogue['events']}
    meta = index(sources['meta'])
    local = defaultdict(set)
    for mid, row in meta.items():
        local[(row['seriesProvider'], row['sourceSeriesId'])].add(mid)

    selected = [row for row in rows.values()
                if LEAGUES.get(row['window']) == league_ids[meta[row['id']]['leagueId']]]
    groups = defaultdict(lambda: defaultdict(set))
    for row in selected:
        groups[row['window']][row['series']].add(row['id'])
    ready = {mid for mid, row in rows.items() if row['complete']}
    membership = {}
    drafts = {}
    coverage = {}
    for window, series in groups.items():
        league = LEAGUES[window]
        for key, ids in series.items():
            provider, sid = json.loads(key)
            members = local[(provider, sid)]
            require({league_ids[meta[i]['leagueId']] for i in members} == {league}, 'Series spans leagues')
            membership[key] = source_membership(archives[league], members, sid, check_score=True)
            drafts[key] = dict(window=window, withInputs=sorted(ids & ready), missingInputs=sorted(ids - ready))
        coverage[window] = dict(
            targetMaps=sum(map(len, series.values())), observedSeries=len(series),
            valveMembershipCounts=dict(sorted(Counter(membership[k]['status'] for k in series).items())),
            alreadyCovered=covered_map_count(series, membership, ready))
        require(coverage[window]['alreadyCovered'] == latest['windows'][window]['bracketAfter'],
                'Existing complete series no longer reproduce')

    events = rank_events(dict(base, maps=selected), catalogue, sources, builds, clocks, ready, membership,
                         windows=tuple(LEAGUES))
    require({(row['window'], row['providerLeagueId']) for row in events} == set(LEAGUES.items()), 'Unexpected scope')
    scheduled_requests(events, builds, clocks)
    maps = index(sources['history']['maps'])
    for event in events:
        for batch in event['batches']:
            missing = []
            for mid in batch['headerIds']:
                try:
                    archived_replay_url(maps[mid], int(event['providerLeagueId']), archive_root=archive_root)
                except ValueError as error:
                    if str(error) != 'Missing pinned map receipt: ' + mid:
                        raise
                    missing.append(mid)
            batch['missingLocalReplayLocators'] = missing

    return dict(format='h3-validation-calibration-queue-v1', inputs=inputs,
                sourcePinsSha256=latest['sourcePinsSha256'], scope='exposed_development_only',
                plannerLimit='at_most_one_new_history_map_per_pending_target',
                coverage=coverage, series={key: dict(membership[key], **drafts[key]) for key in sorted(membership)},
                events=events,
                trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = plan(args.archive_root)
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, allow_nan=False) + '\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published queue differs')
    for event in result['events']:
        print(json.dumps({key: event[key] for key in ('window', 'observedSeries', 'targetMaps', 'excluded')}))
        for batch in event['batches']:
            print(json.dumps({key: batch[key] for key in
                              ('buildHypothesis', 'candidateSeries', 'uniqueRequests', 'missingLocalReplayLocators')}))
