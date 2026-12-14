"""Verify the five replay headers in the registered DreamLeague 29 validation batch."""
import argparse
from datetime import datetime, timezone
import json
from os import link
from pathlib import Path
from tempfile import TemporaryDirectory

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_bracket_requests import FIRST, covered_map_count
from plan_h3_series_requests import LATEST, observations_through_dreamleague
from plan_h3_validation_calibration import BRACKETS, LAST
from review_h3_birmingham_6726 import CLIENT, SECOND, client_index
from review_h3_birmingham_build import archived_replay_url
from review_h3_birmingham_evening import QUEUE
from review_h3_dreamleague_two_series import changed_coverage, record_evidence
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import capture_url, captured_header, read_pinned, require, save
from review_h3_wallachia_three_series import EVENING


PLAN = ('docs/evidence/s3-04-h3-validation-calibration-queue.json',
        '5da2952effb8bfae98e41d9822dda4c14a5615f3cab763826885fcde9947e7cd')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-validation-batch.json')
CACHE = Path('.tools/h3-dreamleague-validation-batch')
LEAGUE = '19696'
BUILD = '6790'
SERIES = ('1099020', '1098673', '1099328')
BASELINE = (LATEST, FIRST, SECOND, QUEUE, EVENING, LAST)


def load_batch(archive_root):
    queue = read_pinned(*PLAN)
    require(queue['scope'] == 'exposed_development_only', 'Wrong cohort')
    event, = [e for e in queue['events'] if e['window'] == 'validation' and e['providerLeagueId'] == LEAGUE]
    batch, = [b for b in event['batches'] if b['buildHypothesis'] == BUILD]
    require(tuple(json.loads(g['series'])[1] for g in batch['batch']) == SERIES, 'Batch series changed')
    pending = {mid for g in batch['batch'] for mid in g['pending']}
    require(len(pending) == 5 and pending == set(batch['headerIds']) and not batch['clockIds']
            and not batch['missingLocalReplayLocators'], 'Batch request budget changed')
    sources = load_sources(archive_root)
    require(digest(PINS.read_bytes()) == queue['sourcePinsSha256'], 'Source manifest changed')
    maps = index(sources['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=archive_root)
                for mid in batch['headerIds']}
    return queue, batch, sources, maps, locators


def capture(maps, locators, cache=CACHE, *, retry_transport=False):
    cache.mkdir(exist_ok=True)
    for mid, url in locators.items():
        path = cache / (mid + '.json')
        if not path.exists():
            response = capture_url(url)
            receipt = dict(url=url, discoveryReceiptSha256=maps[mid]['receiptSha256'],
                           fetchedAt=datetime.now(timezone.utc).isoformat(), **response)
            captured_header(mid, maps[mid], receipt)
            if retry_transport:
                require(receipt['status'] is not None, f'Replay transport failed for {mid}')
                with TemporaryDirectory(dir=cache) as directory:
                    staged = Path(directory) / path.name
                    save(staged, receipt)
                    link(staged, path)
            else:
                save(path, receipt)
        row = json.loads(path.read_bytes())
        require(row['url'] == url, 'Replay locator changed')
        result = captured_header(mid, maps[mid], row)
        print(json.dumps({key: value for key, value in dict(matchId=mid, **result).items()
                          if key in ('matchId', 'httpStatus', 'serverBuild')}), flush=True)


def review(archive_root, queue, batch, sources, maps, locators):
    baseline = [read_pinned(*pin) for pin in BASELINE]
    client = read_pinned(archive_root.joinpath(*Path(CLIENT[0]).parts[1:]), CLIENT[1])
    sources['matchingBirminghamIndices'] = {'6726': client_index(client, sources['birmSource']['indices']['6725'])}
    builds, clocks = observations_through_dreamleague(sources, *baseline)
    before_audit, before = audit_rows(sources, builds, clocks)
    require({w: s['complete'] for w, s in before_audit['windows'].items()}
            == {w: s['after'] for w, s in baseline[-1]['windows'].items()}, 'Published baseline changed')

    evidence = {}
    headers = {}
    for mid, url in locators.items():
        path = CACHE / (mid + '.json')
        data = path.read_bytes()
        evidence[mid] = digest(data)
        row = json.loads(data)
        require(row['url'] == url and mid not in builds, 'Unexpected replay locator or duplicate header')
        header = captured_header(mid, maps[mid], row)
        build = header['serverBuild']
        headers[mid] = {key: value for key, value in header.items() if key != 'fetchedAt'}
        if build is not None:
            record_evidence(builds, mid, build)

    after_audit, after = audit_rows(sources, builds, clocks)
    gained = changed_coverage(before, after)
    require(set(gained) <= locators.keys(), 'Unexpected change outside selected targets')
    bracket = BRACKETS[LEAGUE]
    bracket_sha = queue['inputs'][bracket]
    archive = read_pinned(archive_root.joinpath(*Path(bracket).parts[1:]), bracket_sha)
    require(str(archive['info']['league_id']) == LEAGUE, 'Unexpected Valve league')
    series = []
    for group in batch['batch']:
        key = group['series']
        provider, sid = json.loads(key)
        members = {m['matchId'] for m in sources['meta']
                   if m['seriesProvider'] == provider and m['sourceSeriesId'] == sid}
        require(members == set(group['targets']), 'Frozen series membership differs')
        membership = source_membership(archive, members, sid, check_score=True)
        require(membership == {k: v for k, v in queue['series'][key].items()
                               if k not in ('window', 'withInputs', 'missingInputs')}
                and membership['status'] == 'complete_map_list', 'Valve series differs from plan')
        drafts = []
        for mid in sorted(members, key=lambda match_id: int(maps[match_id]['startedAtUs'])):
            row = after[mid]
            require(row['window'] == 'validation' and row['series'] == key, 'Target moved to another window or series')
            drafts.append(dict(matchId=mid, cutoffAtUs=maps[mid]['startedAtUs'], serverBuild=row['build'],
                               clientDelta=row['client'], timelySameBuildHistoryIds=row['timely'],
                               pairCoverage=coverage([maps[i] for i in row['timely']], maps[mid]),
                               complete=row['complete']))
        series.append(dict(seriesKey=key, valveMembership=membership, drafts=drafts,
                           complete=all(d['complete'] for d in drafts)))

    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'validation'}
    previous = covered_map_count(groups, queue['series'], {mid for mid, row in before.items() if row['complete']})
    current = covered_map_count(groups, queue['series'], {mid for mid, row in after.items() if row['complete']})
    require(previous == queue['coverage']['validation']['alreadyCovered'], 'Whole-series coverage differs from plan')
    return dict(format='h3-dreamleague-validation-batch-v1', scope='exposed_development_only',
                inputs=dict((*BASELINE, CLIENT, PLAN, (bracket, bracket_sha))),
                sourcePinsSha256=queue['sourcePinsSha256'], receiptSha256=evidence, headers=headers,
                historicalClocks={},
                targetSeries=series, newlyCoveredMaps=gained, validationWholeSeries=dict(before=previous, after=current),
                windows={w: dict(before=s['complete'], after=after_audit['windows'][w]['complete'])
                         for w, s in before_audit['windows'].items()},
                strictEligibleMaps=after_audit['strictEligibleMaps'], trainingPerformed=False,
                outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    queue, batch, sources, maps, locators = load_batch(args.archive_root)
    if args.mode == 'capture':
        capture(maps, locators)
    else:
        result = review(args.archive_root, queue, batch, sources, maps, locators)
        if args.mode == 'write':
            save(REPORT, result)
        else:
            require(result == json.loads(REPORT.read_bytes()), 'Published batch report differs')
        print(json.dumps(result['validationWholeSeries']))
