"""Replay the DreamLeague 29 draft-history check on exposed development data."""
import argparse
import json
from pathlib import Path

from review_h3_three_pilot_clocks import (
    BUILDS, HISTORY, INPUTS as PILOT_INPUTS, META, PATCHES, alternative_pool,
    captured_header, clock_row, coverage, processed_before, read_pinned, require,
)

REPORT = Path('docs/evidence/s3-04-h3-dreamleague-6790-clocks.json')
SOURCES = '.tools/h3-dl29-6790-receipts-r1.json'
ORIGINAL = '8813536582'
ORIGINAL_CLOCK = f'.tools/h3-three-clocks-r1/stratz-{ORIGINAL}.json'
INPUTS = {p: PILOT_INPUTS[p] for p in (HISTORY, META, PATCHES, BUILDS, ORIGINAL_CLOCK)}
INPUTS[SOURCES] = 'a84695b165bb46ef7894563b9fb52ddb322c704bb4a8186a25eb6d88656cda7e'
DAY_US = 86400 * 10**6


def match_day_candidates(pool, first):
    """Select every alternative on the UTC completion day contributing an allied pair."""
    day = int(first['startedAtUs']) // DAY_US
    candidates = []
    for match in pool:
        if int(match['completedAtUs']) // DAY_US != day:
            continue
        pairs = coverage([match], first)['pairs']
        if pairs['radiantAlly'] or pairs['direAlly']:
            candidates.append(match)
    return candidates


def as_of_target(target, histories, clocks, builds):
    cutoff = int(target['startedAtUs'])
    examined = [m for m in histories if builds[m['matchId']] == builds[target['matchId']]
                and builds[target['matchId']] is not None]
    timely = [m for m in examined if processed_before(clocks[m['matchId']], cutoff)]
    return dict(matchId=target['matchId'], cutoffAtUs=target['startedAtUs'],
                sameBuildBeforeClockFilter=coverage(examined, target),
                afterClockFilter=coverage(timely, target))


def review():
    data = {path: read_pinned(path, digest) for path, digest in INPUTS.items()}
    history = data[HISTORY]['maps']
    maps = {m['matchId']: m for m in history}
    require(len(history) == len(maps), 'Duplicate map in history')
    window = data[PATCHES]['windows']['validation']
    targets = sorted((m for m in history if m['seriesId'] == window['seriesId']), key=lambda m: int(m['startedAtUs']))
    require([m['matchId'] for m in targets] == ['8813653439', '8813775647'] and
            all(t['priorMaps'] == [ORIGINAL] for t in window['targets']), 'Original pilot changed')
    pool = alternative_pool(maps, data[META], targets, [ORIGINAL])
    candidates = match_day_candidates(pool, targets[0])
    ids = [m['matchId'] for m in candidates]
    receipts = data[SOURCES]
    require(set(receipts) == set(ids) | {'stratz-' + mid for mid in ids}, 'Incomplete or extra receipt')
    original_ids = [ORIGINAL] + [m['matchId'] for m in targets]
    builds = {mid: data[BUILDS]['headers'][mid]['serverBuild'] for mid in original_ids}
    require(all(builds[mid] == '6790' and data[PATCHES]['maps'][mid]['versionId'] == 187
                for mid in original_ids), 'Pilot build or version changed')
    headers = {mid: captured_header(mid, maps[mid], receipts[mid]) for mid in ids}
    builds.update({mid: h['serverBuild'] for mid, h in headers.items()})
    require(all(maps[mid]['canonicalPatchId'] is None and maps[mid]['knownAtUs'] is None
                for mid in ids + original_ids), 'Review new strict availability evidence')
    histories = [maps[ORIGINAL], *candidates]
    clocks = {}
    for m in histories:
        mid = m['matchId']
        receipt = data[ORIGINAL_CLOCK] if mid == ORIGINAL else receipts['stratz-' + mid]
        clocks[mid] = clock_row(m, receipt, True, league=int(window['leagueId']), version=187)
    rows = [as_of_target(t, histories, clocks, builds) for t in targets]
    return dict(format='h3-dreamleague-6790-provider-clocks-v1', scope='exposed_development_only',
                inputs=INPUTS, seriesId=window['seriesId'], providerLeagueId=window['leagueId'],
                alternativePoolSize=len(pool), matchDayPairCandidateIds=ids, originalId=ORIGINAL,
                headers=headers, clocks=clocks, targets=rows,
                wholeSeriesCovered=all(r['afterClockFilter']['covered'] for r in rows),
                verifiedAsOfSeries=0, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    args = parser.parse_args()
    result = review()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, allow_nan=False) + '\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Frozen DreamLeague report differs')
    for row in result['targets']:
        print(row['matchId'], row['afterClockFilter'])
