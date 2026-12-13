"""Verify the frozen request for Wallachia 7 series 1072558 and recalculate H3 coverage."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_receipt_recovery import recovery_state
from plan_h3_wallachia7_history import LAST, PLAN, plan
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_dreamleague_two_series import changed_coverage
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save
from review_h3_wallachia7 import BLAST_6697, LEAGUE, build_baseline
from review_h3_wallachia7_history import PROFILE, verify_archived_map
from review_h3_wallachia7_6719 import BUILD, CACHE, DOTABUFF, FILES, HEADERS, TRACKER


REQUEST = (PLAN, '3956e210379eb978cf0e0e3fc920cf40e9dcd61c28f907740fffc1b53208c519')
CAPTURES = Path('.tools/h3-wallachia7-1072558-readback')
REPORT = Path('docs/evidence/s3-04-h3-wallachia7-1072558.json')


def timely_donors(donors, target, builds, clocks):
    same_build = [donor for donor in donors if builds.get(donor['matchId']) == builds[target['matchId']] == BUILD]
    timely, _ = inspect_history(target, same_build, clocks)
    return [donor['matchId'] for donor in timely]


def review(root):
    request, previous, profile = (read_pinned(*pin) for pin in (REQUEST, LAST, PROFILE))
    require(plan(root) == request and request['buildHypothesis'] == BUILD, 'Request plan changed')
    state = recovery_state(Path('.tools'))
    require(state['sourcePinsSha256'] == previous['sourcePinsSha256'], 'H3 corpus changed')
    sources = state['sources']
    maps = index(sources['history']['maps'])
    membership = request['targetMembership']
    key = json.dumps(['opendota', membership['valveSeriesId']], separators=(',', ':'))
    require(state['membership'][key] == membership, 'Training series membership changed')

    builds, clocks, profiles = build_baseline(state, read_pinned(*BLAST_6697))
    add_observations(read_pinned(*HEADERS), builds, clocks)
    add_observations(previous, builds, clocks)
    client, profiles[BUILD] = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                                    tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(client == profile['client'], 'Build profile changed')
    initial, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    baseline = training_whole_series(state, before)
    require(baseline == previous['trainingWholeSeries']['after'] and
            {w: r['complete'] for w, r in initial['windows'].items()}
            == {w: r['after'] for w, r in previous['windows'].items()}, 'Coverage baseline differs')

    targets, donors = request['targetHeaderIds'], request['additionalHeaderIds']
    replay_ids = targets + donors
    require(not set(replay_ids).intersection(builds) and not set(donors).intersection(clocks), 'Evidence already exists')
    receipts, hashes = {}, {}
    load_receipts(CAPTURES, replay_ids, receipts, hashes)
    headers = {}
    for mid in replay_ids:
        _, url = verify_archived_map(root, maps[mid])
        receipt = receipts[mid]
        require(receipt['url'] == url, 'Replay locator differs')
        headers[mid] = captured_header(mid, maps[mid], receipt)
    require(all(header['serverBuild'] == BUILD for header in headers.values()), 'Observed builds differ from request')
    load_receipts(CAPTURES, ['stratz-' + mid for mid in donors], receipts, hashes)
    historical = {mid: clock_row(maps[mid], receipts['stratz-' + mid], True, league=int(LEAGUE), version=183)
                  for mid in donors}
    add_observations(dict(headers=headers, historicalClocks=historical), builds, clocks)
    current, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    results = []
    for mid in membership['sourceMapIds']:
        row = after[mid]
        require(row['build'] == BUILD and row['window'] == 'train' and row['series'] == key, 'Target scope changed')
        timely = timely_donors([maps[donor] for donor in donors], maps[mid], builds, clocks)
        require(set(timely) == set(donors).intersection(row['timely']), 'History cutoff mismatch')
        results.append(dict(matchId=mid, startedAtUs=maps[mid]['startedAtUs'], timelyNewHistory=timely,
                            completeBefore=before[mid]['complete'], completeAfter=row['complete'],
                            historyCoverage=coverage([maps[i] for i in row['timely']], maps[mid])))
    gained = changed_coverage(before, after)
    return dict(format='h3-wallachia7-1072558-review-v1', scope=request['scope'],
                sourcePinsSha256=state['sourcePinsSha256'],
                inputs={**previous['inputs'], LAST[0].as_posix(): LAST[1], PLAN.as_posix(): REQUEST[1]},
                receiptSha256=hashes, headers=headers, historicalClocks=historical,
                targetMembership=membership, targets=results, newlyCoveredMaps=gained,
                otherGains=[after[mid] for mid in gained if mid not in membership['sourceMapIds']],
                trainingWholeSeries=dict(before=baseline, after=training_whole_series(state, after)),
                windows={w: dict(before=r['complete'], after=current['windows'][w]['complete'])
                         for w, r in initial['windows'].items()}, strictEligibleMaps=current['strictEligibleMaps'],
                trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = review(args.archive_root)
    if args.mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published coverage report differs')
    print(json.dumps(result['trainingWholeSeries']))
