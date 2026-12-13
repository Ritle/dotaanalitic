"""Reproduce the EWC calibration batch from the frozen H3 development queue."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_bracket_requests import BRACKETS as VALVE_INDEX, covered_map_count, scheduled_requests
from plan_h3_series_requests import EVENTS, observations_through_dreamleague, rank_events
from plan_h3_validation_calibration import BRACKETS
from review_h3_birmingham_6726 import CLIENT, client_index
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_validation_batch import BASELINE, PLAN, capture
from review_h3_first_batches import audit_rows, needed_clocks, review_batches
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save


VALIDATION = ('docs/evidence/s3-04-h3-dreamleague-validation-batch.json',
              'cd12d69d6088b93d8ec81eec9b975e1cc51b7ee8e05c744cedaed27466ea9cc1')
CACHE = Path('.tools/h3-ewc-calibration-batch')
REPORT = Path('docs/evidence/s3-04-h3-ewc-calibration-batch.json')
LEAGUE = '19785'
BUILD = '6852'
SERIES = ('1118336', '1118572', '1118894')


def load_development_batch(league, window, build):
    queue = read_pinned(*PLAN)
    require(queue['scope'] == 'exposed_development_only' and
            digest(PINS.read_bytes()) == queue['sourcePinsSha256'], 'Unexpected H3 corpus')
    event, = [e for e in queue['events'] if e['window'] == window and e['providerLeagueId'] == league]
    batch, = [b for b in event['batches'] if b['buildHypothesis'] == build]
    return dict(queue, events=[dict(event, batches=[batch])]), batch


def load_batch():
    queue, batch = load_development_batch(LEAGUE, 'calibration', BUILD)
    require(tuple(json.loads(g['series'])[1] for g in batch['batch']) == SERIES
            and len(set(batch['headerIds'])) == 6 and len(batch['clockIds']) == 2
            and not batch['missingLocalReplayLocators'], 'EWC batch changed')
    sources = load_sources()
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE)) for mid in batch['headerIds']}
    return queue, batch, sources, maps, locators


def prior_evidence(sources, *additional):
    reports = [read_pinned(*pin) for pin in (*BASELINE, VALIDATION, *additional)]
    client = read_pinned(*CLIENT)
    sources['matchingBirminghamIndices'] = {'6726': client_index(client, sources['birmSource']['indices']['6725'])}
    builds, clocks = observations_through_dreamleague(sources, *reports)
    baseline = {w: row['after'] for w, row in reports[-1]['windows'].items()}
    return builds, clocks, baseline


def required_clocks(batch, sources, maps, locators, receipts, builds, clocks, *, verified_client_profiles=None):
    observed = builds.copy()
    for mid, url in locators.items():
        require(receipts[mid]['url'] == url and mid not in observed, 'Replay locator or baseline differs')
        build = captured_header(mid, maps[mid], receipts[mid])['serverBuild']
        if build is not None:
            observed[mid] = build
    _, rows = audit_rows(sources, observed, clocks, verified_client_profiles=verified_client_profiles)
    needed = needed_clocks(batch, rows, observed)
    require(not needed.intersection(clocks), 'Duplicate clock request')
    return sorted(needed)


def review_development_batch(queue, sources, maps, locators, builds, clocks, baseline, receipts,
                             *, versions, inputs, report_format, verified_client_profiles=None):
    event, = queue['events']
    league = event['providerLeagueId']
    bracket = BRACKETS[league]
    valve = read_pinned(*VALVE_INDEX)[league]
    require(valve['file'] == bracket and valve['sha256'] == queue['inputs'][bracket], 'Valve archive differs')
    origins = {mid: dict(url=url, sourceSha256=maps[mid]['receiptSha256']) for mid, url in locators.items()}
    report, before, after = review_batches(
        queue, receipts, sources, builds, clocks, origins, [valve], baseline,
        dict((*BASELINE, VALIDATION, CLIENT, PLAN, VALVE_INDEX, *inputs)), report_format=report_format,
        check_score=True, versions={league: versions}, verified_client_profiles=verified_client_profiles)
    for group in report['targetSeries']:
        planned = queue['series'][group['seriesKey']]
        actual = group['valveMembership']
        require(actual['status'] == 'complete_map_list' and all(planned[k] == v for k, v in actual.items()),
                'Series membership differs from reviewed bracket')
    return report, before, after


def review(queue, sources, maps, locators, builds, clocks, baseline, receipts, hashes):
    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, baseline, receipts,
        versions={BUILD: 188}, inputs=(EVENTS,), report_format='h3-ewc-calibration-batch-v1')
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'calibration'}

    def totals(rows):
        return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})

    previous = totals(before)
    require(previous == queue['coverage']['calibration']['alreadyCovered'], 'Calibration baseline differs')
    report['calibrationWholeSeries'] = dict(before=previous, after=totals(after))
    report['receiptSha256'] = hashes
    targets = [row for row in after.values() if row['series'] in groups and row['window'] == 'calibration']
    ready = {row['id'] for row in targets if row['complete']}
    event, = rank_events(dict(maps=targets), read_pinned(*EVENTS), sources, builds, clocks, ready,
                         queue['series'], windows=('calibration',))
    require(event['providerLeagueId'] == LEAGUE and event['observedSeries'] == len(groups),
            'Calibration cohort changed')
    scheduled_requests([event], builds, clocks)
    report['nextRequestPlan'] = event
    return report


def load_receipts(cache, names, receipts, hashes):
    for name in names:
        raw = (cache / (name + '.json')).read_bytes()
        hashes[name] = digest(raw)
        receipts[name] = json.loads(raw)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    mode = parser.parse_args().mode
    queue, batch, sources, maps, locators = load_batch()
    if mode == 'capture':
        capture(maps, locators, CACHE)
    builds, clocks, baseline = prior_evidence(sources)
    receipts, hashes = {}, {}
    load_receipts(CACHE, locators, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks)
    if mode in ('capture', 'clocks'):
        print(json.dumps(needed))
    else:
        load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)
        result = review(queue, sources, maps, locators, builds, clocks, baseline, receipts, hashes)
        if mode == 'write':
            save(REPORT, result)
        else:
            require(result == json.loads(REPORT.read_bytes()), 'Published EWC report differs')
        print(json.dumps(result['calibrationWholeSeries']))
