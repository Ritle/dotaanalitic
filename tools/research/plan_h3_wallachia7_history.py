"""Find a minimal joint request for the other partial Wallachia BO3. No provider calls."""
import argparse
from datetime import datetime
from itertools import combinations
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, inspect_history
from review_h3_birmingham_1078322 import add_observations
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import coverage
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7_history import (
    BRACKETS, BUILD, HEADERS, LEAGUE, OUTPUT, PROFILE, verified_series, verify_archived_map,
)


LAST = (OUTPUT, '7de8a76600743724e4bc13eafb4502e032601aadc41f40813b2aac60d6a9649a')
PLAN = Path('docs/evidence/s3-04-h3-wallachia7-1072558-plan.json')


def joint_request(targets, known, candidates, *, request_cost=None, max_sources=3):
    # All supplemental maps must precede the earliest target. Resolve ties by completion time and ID.
    ordered = sorted(candidates, key=lambda m: (int(m['completedAtUs']), m['matchId']))
    require(len({m['matchId'] for m in ordered}) == len(ordered), 'Duplicate candidate')
    for count in range(min(max_sources, len(ordered)) + 1):
        options = [group for group in combinations(ordered, count)
                   if all(coverage([*known, *group], target)['covered'] for target in targets)]
        if options:
            best = min(options, key=lambda g: (request_cost(g) if request_cost else 0,
                                               tuple((int(m['completedAtUs']), m['matchId']) for m in reversed(g))))
            return len(options), [m['matchId'] for m in best]
    return 0, None


def plan(root):
    previous, profile, headers = (read_pinned(*pin) for pin in (LAST, PROFILE, HEADERS))
    require(digest(PINS.read_bytes()) == previous['sourcePinsSha256'] and
            previous['scope'] == 'exposed_development_only', 'Wrong cohort')
    pin = json.loads(PINS.read_bytes())['history']
    maps = index(read_pinned(pin['path'], pin['sha256'])['maps'])
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    membership = verified_series(archive, maps, '1072558')
    extra = profile['additionalCoverage']
    require(extra['valveMembership'] == membership and extra['row']['window'] == 'train'
            and extra['row']['complete'] and extra['row']['build'] == BUILD, 'Unexpected partial series')
    targets = sorted([maps[mid] for mid in membership['sourceMapIds'] if mid != extra['row']['id']],
                     key=lambda m: int(m['startedAtUs']))
    builds, clocks = {}, {}
    for batch in (headers, previous):
        add_observations(batch, builds, clocks)
    require(len(targets) == 2 and all(m['matchId'] not in builds for m in targets), 'Target scope changed')
    start = int(datetime.fromisoformat(profile['client']['steamTrackingCommitAt']).timestamp()) * 10**6
    ids = {str(mid) for info in archive['series_infos'] for mid in info['match_ids']}
    pool = [m for m in historical_pool(maps, builds, build=BUILD)
            if m['matchId'] in ids and int(m['startedAtUs']) >= start]
    known, possible = inspect_history(targets[0], pool, clocks)
    options, supplements = joint_request(targets, known, [m for m in possible if m['matchId'] not in builds])
    require(supplements is not None, 'No joint request within budget')
    checks = {}
    for mid in [*(m['matchId'] for m in targets), *supplements]:
        row = maps[mid]
        verified_series(archive, maps, row['seriesId'])
        path, _ = verify_archived_map(root, row)
        checks[mid] = dict(seriesId=row['seriesId'], path=path, payloadSha256=row['receiptSha256'])
    return dict(format='h3-wallachia7-shared-request-v1', scope=previous['scope'], previousReportSha256=LAST[1],
                targetMembership=membership, targetHeaderIds=[m['matchId'] for m in targets],
                buildHypothesis=BUILD, knownHistoryIds=[m['matchId'] for m in known],
                minimumCombinations=options, additionalHeaderIds=supplements,
                maximumClockRequestsAfterBuildCheck=len(supplements), archivedReceipts=checks,
                providerRequests=0, trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = plan(args.archive_root)
    if args.mode == 'write':
        save(PLAN, result)
    else:
        require(result == json.loads(PLAN.read_bytes()), 'Published request plan differs')
    print(json.dumps(result['additionalHeaderIds']))
