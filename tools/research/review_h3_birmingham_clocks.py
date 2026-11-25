"""Replay provider-clock coverage and its upper bound within the frozen Birmingham build audit."""
import argparse
import json
from pathlib import Path

from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_three_pilot_clocks import HISTORY, META, INPUTS as PILOT_INPUTS, alternative_pool, captured_header, read_pinned, require

BUILDS = 'docs/evidence/s3-04-h3-birmingham-series.json'
REPORT = Path('docs/evidence/s3-04-h3-birmingham-clocks.json')
FIRST = '.tools/h3-three-clocks-r1/stratz-8739472184.json'
EXTRA = '.tools/h3-b6725-replacements-r1.json'
INPUTS = {p: PILOT_INPUTS[p] for p in (HISTORY, META, FIRST)}
INPUTS[EXTRA] = '17346bccedfa1cecd3a39fdc100ad485c90e51fbd2308217209e7820410df1c9'
INPUTS[BUILDS] = 'd5524bbf52f729f3b205577f2d2fe36d3db5f6d0c1648a0face679480e809ecb'
for mid, digest in {
    '8739850995': '616624c647dc47dacec76d707beebec2d5045ed00e0432f131af73db2d6bc639',
    '8739710260': '4d74da4404ecbb10af29b172df942df573cde21901507d92e583fbad920166dc',
    '8740634671': 'e9888b1a6def5931db1a489db70c93017f0439ee8183635fff95622f268d3477',
    '8740039655': '4dc37b5792a86fe5d97573483c053cc31863a146bd9a1a8195960e4324c0c04b',
}.items():
    INPUTS[f'.tools/h3-b6725-r1/stratz-{mid}.json'] = digest


def review_target(target, original, build_maps, clocks):
    cutoff = int(target['startedAtUs'])
    earliest = cutoff - 90 * 86400 * 10**6
    timely, possible = [], []
    for m in build_maps:
        if (not m['seriesId'] or m['seriesId'] == target['seriesId'] or m['isPro'] is not True
                or not earliest <= int(m['startedAtUs']) < int(m['completedAtUs']) < cutoff):
            continue
        clock = clocks.get(m['matchId'])
        if clock and processed_before(clock, cutoff):
            timely.append(m)
        # For the upper bound grant missing clocks the earliest possible processing time.
        if not clock or all(v is None or v * 10**6 < cutoff for v in (clock['parsedDateTime'], clock['statsDateTime'])):
            possible.append(m)
    observed = clocks[original]
    latest = [observed[k] for k in ('parsedDateTime', 'statsDateTime')]
    margin = cutoff - max(latest) * 10**6 if None not in latest else None
    return dict(matchId=target['matchId'], cutoffAtUs=target['startedAtUs'],
                originalLeadUs=margin, original=coverage([m for m in timely if m['matchId'] == original], target),
                pooled=coverage(timely, target), upperBound=coverage(possible, target))


def review():
    data = {p: read_pinned(p, h) for p, h in INPUTS.items()}
    pilots = data[BUILDS]['series']
    maps = {m['matchId']: m for m in data[HISTORY]['maps']}
    require(len(maps) == len(data[HISTORY]['maps']), 'Duplicate history ID')
    ids = set()
    for pilot in pilots:
        require(pilot['earlierBuild'] == '6725' and all(t['serverBuild'] == '6725' for t in pilot['targets']),
                'Build differs from frozen pilot')
        ids.update([pilot['earlierMatchId'], *(t['matchId'] for t in pilot['targets'])])
    build_maps = [maps[mid] for mid in sorted(ids)]
    require(all(m['knownAtUs'] is None and m['canonicalPatchId'] is None for m in build_maps),
            'Review new evidence of availability')
    clocks = {}
    for path, receipt in data.items():
        if '/stratz-' in path:
            mid = Path(path).stem.removeprefix('stratz-')
            clocks[mid] = clock_row(maps[mid], receipt, True, league=19422, version=183)
    require(set(clocks) == {p['earlierMatchId'] for p in pilots}, 'Historical receipt set differs')
    series = []
    for pilot in pilots:
        provider, series_id = json.loads(pilot['seriesKey'])
        original = pilot['earlierMatchId']
        targets = sorted((m for m in maps.values() if m['seriesId'] == series_id), key=lambda m: int(m['startedAtUs']))
        require(provider == 'opendota' and len(targets) == 2 and
                [m['matchId'] for m in targets] == [t['matchId'] for t in pilot['targets']], 'Incomplete series')
        rows = []
        for target, baseline in zip(targets, pilot['targets']):
            before = coverage([maps[original]], target)
            require(before['covered'] and before['pairs'] == baseline['pairs'], 'Original pair counts differ')
            rows.append(review_target(target, original, build_maps, clocks))
        series.append(dict(seriesId=series_id, originalId=original, targets=rows))
    partial, = [s for s in series if s['targets'][0]['pooled']['covered'] and not s['targets'][1]['pooled']['covered']]
    second = partial['targets'][1]
    target = maps[second['matchId']]
    retained = [maps[mid] for mid in second['pooled']['historyIds']]
    pool = alternative_pool(maps, data[META], [target], ids)
    options = [m for m in pool if coverage(retained + [m], target)['covered']]
    receipts = data[EXTRA]
    option_ids = {m['matchId'] for m in options}
    require(set(receipts) == option_ids | {'stratz-' + mid for mid in option_ids}, 'Replacement set differs')
    headers = {}
    extra_clocks = {}
    for m in options:
        mid = m['matchId']
        headers[mid] = captured_header(mid, m, receipts[mid])
        require(headers[mid]['serverBuild'] == '6725' and m['canonicalPatchId'] is None and m['knownAtUs'] is None,
                'Review replacement build or availability')
        extra_clocks[mid] = clock_row(m, receipts['stratz-' + mid], True, league=19422, version=183)
    combined_clocks = clocks | extra_clocks
    for s in series:
        for t in s['targets']:
            checked = review_target(maps[t['matchId']], s['originalId'], build_maps + options, combined_clocks)
            t['withReplacements'] = checked['pooled']
    summary = {}
    for kind in ('original', 'pooled', 'upperBound', 'withReplacements'):
        summary[kind] = dict(maps=sum(t[kind]['covered'] for s in series for t in s['targets']),
                             completeSeries=sum(all(t[kind]['covered'] for t in s['targets']) for s in series))
    replacement = dict(selectionSeries=partial['seriesId'], selectionMap=target['matchId'], alternativePoolSize=len(pool),
                       candidateIds=[m['matchId'] for m in options], headers=headers, clocks=extra_clocks)
    return dict(format='h3-birmingham-pilot-clocks-v1', scope='exposed_training_series_only', inputs=INPUTS,
                serverBuild='6725', buildMapIds=sorted(ids), historicalClocks=clocks, series=series,
                replacements=replacement, summary=summary, verifiedAsOfSeries=0, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    args = parser.parse_args()
    result = review()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, allow_nan=False)+'\n')
    else:
        require(json.loads(REPORT.read_bytes()) == result, 'Frozen Birmingham clock review differs')
    print(json.dumps(result['summary']))
