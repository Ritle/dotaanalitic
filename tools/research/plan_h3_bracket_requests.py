"""Rank new H3 source requests only for whole series linked by native map IDs to completed Valve nodes."""
import argparse
from collections import defaultdict
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_series_requests import BASE, EVENTS, LATEST, attach_locators, observations_through_dreamleague, rank_events
from review_h3_dreamleague_two_series import record_evidence
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import read_pinned, require

FIRST = ('docs/evidence/s3-04-h3-first-batches.json', '0e3e4c1acb1a232efe0aebea6db433abfb94ddff72f7bfdac2e1d88991c94a60')
BRACKETS = ('.tools/h3-gqueue-brackets/sources.json', '23b0ddf9faf6b318b2ca0805a86ce25ae1f412c58c1a7069a964806f1803ea21')
LOCATORS = ('.tools/h3-gqueue-locators.json', '35a4fa23e099d597026e27f442f387c1f4ac8042df750de55531ba331a070055')
REPORT = Path('docs/evidence/s3-04-h3-bracket-request-plan.json')


def covered_map_count(groups, by_series, ready):
    complete = sorted(key for key, ids in groups.items() if ids <= ready
                      and by_series[key]['status'] == 'complete_map_list'
                      and set(by_series[key]['sourceMapIds']) == ids)
    return dict(series=complete, wholeSeries=len(complete), maps=sum(len(groups[key]) for key in complete))


def scheduled_requests(events, builds, clocks):
    seen = set()
    for event in events:
        for batch in event['batches']:
            for kind, ids, verified in [('header',batch['headerIds'],builds), ('clock',batch['clockIds'],clocks)]:
                for mid in ids:
                    require(mid not in verified and (kind, mid) not in seen, 'Duplicate or already verified request')
                    seen.add((kind, mid))
    return seen


def rank():
    base, latest, first, catalogue, brackets = [read_pinned(*p) for p in (BASE, LATEST, FIRST, EVENTS, BRACKETS)]
    sources = load_sources()
    require(digest(PINS.read_bytes()) == first['sourcePinsSha256'] == base['sourcePinsSha256'], 'Corpus changed')
    builds, clocks = observations_through_dreamleague(sources, latest)
    for mid, h in first['headers'].items():
        if h['serverBuild'] is not None:
            record_evidence(builds, mid, h['serverBuild'])
    for mid, c in first['historicalClocks'].items():
        record_evidence(clocks, mid, {k:c[k] for k in ('parsedDateTime','statsDateTime')})
    audit, rows = audit_rows(sources, builds, clocks)
    require({w:v['complete'] for w,v in audit['windows'].items()} == {w:v['after'] for w,v in first['windows'].items()},
            'Latest coverage changed')
    ready = {mid for mid, row in rows.items() if row['complete']}
    groups = defaultdict(lambda: defaultdict(set))
    for mid, row in rows.items():
        groups[row['window']][row['series']].add(mid)
    meta = index(sources['meta'])
    local_members = defaultdict(set)
    for mid, m in meta.items():
        local_members[(m['seriesProvider'],m['sourceSeriesId'])].add(mid)
    provider_ids = {e['leagueId']:e['providerLeagueId'] for e in catalogue['events']}
    inputs = dict([BASE,LATEST,FIRST,EVENTS,BRACKETS])
    archives = {}
    for lid, ref in brackets.items():
        archive = read_pinned(ref['file'], ref['sha256'])
        require(ref['status'] == 200 and str(archive['info']['league_id']) == lid == ref['key']
                and ref['url'] == 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+lid+'&delay_seconds=0',
                'Invalid league source')
        archives[lid] = archive
        inputs[ref['file']] = ref['sha256']
    membership = {}
    for window, series in groups.items():
        for key, ids in series.items():
            if window not in ('train','development_test') and not ids & ready:
                continue
            provider, sid = json.loads(key)
            members = local_members[(provider,sid)]
            leagues = {provider_ids[meta[i]['leagueId']] for i in members}
            require(len(leagues) == 1, 'Series spans leagues')
            lid, = leagues
            membership[key] = source_membership(archives[lid], members, sid, check_score=True)
    by_window = {w:dict(frozen=audit['windows'][w]['complete'], bracketConfirmed=covered_map_count(series,membership,ready))
                 for w,series in groups.items()}
    events = rank_events(base, catalogue, sources, builds, clocks, ready, membership)
    scheduled_requests(events, builds, clocks)
    return dict(format='h3-bracket-request-plan-v1', inputs=inputs, sourcePinsSha256=first['sourcePinsSha256'],
                scope='exposed_development_only', trainingPerformed=False, deployable=False, strictEligibleMaps=audit['strictEligibleMaps'],
                windows=by_window, membership=membership, events=events), index(sources['history']['maps'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write','verify'))
    args = parser.parse_args()
    result, maps = rank()
    locators = read_pinned(*LOCATORS)
    attach_locators(result['events'], locators, maps)
    result['inputs'][LOCATORS[0]] = LOCATORS[1]
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, ensure_ascii=False)+'\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Archived bracket plan differs')
    print(json.dumps(result['windows']))
