"""Replay the processing-time filter on three exposed H3 development series."""
import argparse
import json
from pathlib import Path

from review_h3_ewc_clocks import PINS, clock_row, coverage, processed_before
from review_h3_late_pilot_builds import captured_header, read_pinned, require

HISTORY = '.tools/s3-04-h3-kill-history-r2.json'
META = '.tools/s304-r2-metadata-r1.json'
PATCHES = 'docs/evidence/s3-04-h3-stratz-pilot-patches.json'
BUILDS = 'docs/evidence/s3-04-h3-dreamleague29-validation.json'
REPORT = Path('docs/evidence/s3-04-h3-three-pilot-clocks.json')
CANDIDATE = '8809303579'
DIRECTORY = '.tools/h3-three-clocks-r1/'
CAPTURES = {
    '8809303579': '6cdc6a60029e7b9906426c60ae3b31814f281dd4c6b7304a3018a52ac4efa328',
    'stratz-8739472184': 'adadfc2b4684b973b361cec75cc5a0f2b628d348ff41d7ac1b4689844fee77c9',
    'stratz-8809303579': '4c188323120d589ad3b35f3d42aea0126c7e9893268161d213c8e3d831b951b6',
    'stratz-8813536582': '8925251f97cfb90aa2dd3d2e2f3649343cbb256987d6d9c1ad4ae1b693829080',
    'stratz-9005874165': '49cf0e7065a1721008921230abe47ad1341b29e303ef19fbba4e00aeb37ca95a',
    'stratz-9009267070': '15b26b2d248834e7551b75da083191f0d7da6965798f960146c1edf4cddf355c',
}
INPUTS = {p: PINS[p] for p in (HISTORY, META, PATCHES)}
INPUTS[BUILDS] = '2fb7a01dc5411b3f277e9e7312fd97a25f9a65d723cea97e13d787ca8ab9b820'
INPUTS.update({DIRECTORY + key + '.json': digest for key, digest in CAPTURES.items()})


def alternative_pool(maps, metadata, targets, original):
    first, last = targets[0], targets[-1]
    target_ids = {t['matchId'] for t in targets}
    target_rows = [r for r in metadata if r['matchId'] in target_ids]
    leagues = {r['leagueId'] for r in target_rows}
    require({r['matchId'] for r in target_rows} == target_ids and len(leagues) == 1, 'Expected one event for the series')
    earliest = int(last['startedAtUs']) - 90 * 86400 * 10**6
    pool = [maps[r['matchId']] for r in metadata if r['leagueId'] in leagues and r['matchId'] in maps]
    pool = [m for m in pool if m['isPro'] is True and m['seriesId'] and m['seriesId'] != first['seriesId']
            and m['matchId'] not in original and earliest <= int(m['startedAtUs']) < int(m['completedAtUs'])
            < int(first['startedAtUs'])]
    require(len({m['matchId'] for m in pool}) == len(pool), 'Duplicate candidate')
    return sorted(pool, key=lambda m: (int(m['completedAtUs']), int(m['matchId'])))


def review():
    data = {p: read_pinned(p, digest) for p, digest in INPUTS.items()}
    maps = {m['matchId']: m for m in data[HISTORY]['maps']}
    patches = data[PATCHES]
    windows = {}
    for split in ('train', 'validation', 'development_test'):
        window = patches['windows'][split]
        targets = sorted((m for m in maps.values() if m['seriesId'] == window['seriesId']),
                         key=lambda m: int(m['startedAtUs']))
        require([t['matchId'] for t in targets] == [t['matchId'] for t in window['targets']], 'Incomplete series')
        originals = window['targets'][0]['priorMaps']
        require(all(t['priorMaps'] == originals for t in window['targets']), 'Pilot history changed')
        ids = originals + [t['matchId'] for t in targets]
        versions = {patches['maps'][mid]['versionId'] for mid in ids}
        require(len(versions) == 1, 'Different STRATZ versions')
        version = versions.pop()
        histories = originals + ([CANDIDATE] if split == 'validation' else [])
        for mid in ids + histories:
            require(maps[mid]['canonicalPatchId'] is None and maps[mid]['knownAtUs'] is None,
                    'Review new patch or availability evidence')
        clocks = {mid: clock_row(maps[mid], data[DIRECTORY+'stratz-'+mid+'.json'], True,
                                 league=int(window['leagueId']), version=version) for mid in histories}
        rows = []
        for target in targets:
            cutoff = int(target['startedAtUs'])
            timely = [maps[mid] for mid in originals if processed_before(clocks[mid], cutoff)]
            rows.append(dict(matchId=target['matchId'], cutoffAtUs=target['startedAtUs'],
                             originalAfterClockFilter=coverage(timely, target)))
        result = dict(seriesId=window['seriesId'], leagueId=window['leagueId'], version=version, clocks=clocks,
                      targets=rows, wholeSeriesCovered=all(r['originalAfterClockFilter']['covered'] for r in rows))
        if not result['wholeSeriesCovered']:
            pool = alternative_pool(maps, data[META], targets, originals)
            result['alternativePoolSize'] = len(pool)
            result['pooledAlternativeCoverageBeforeClockAndBuild'] = [coverage(pool,t)['pairs'] for t in targets]
        if split == 'validation':
            missing = [t for t,r in zip(targets,rows) if not r['originalAfterClockFilter']['covered']]
            candidate = next(m for m in pool if all(coverage([m], t)['covered'] for t in missing))
            require(candidate['matchId'] == CANDIDATE, 'Earliest replacement changed')
            header = captured_header(CANDIDATE, candidate, data[DIRECTORY+CANDIDATE+'.json'])
            builds = [data[BUILDS]['headers'][t['matchId']]['serverBuild'] for t in targets]
            require(header['serverBuild'] and all(builds) and header['serverBuild'] not in builds,
                    'Re-evaluate replacement eligibility')
            result['replacementReview'] = dict(matchId=CANDIDATE, header=header, targetBuilds=builds,
                                                reason='different_server_build')
        windows[split] = result
    return dict(format='h3-three-pilot-processing-times-v1', scope='exposed_development_only',
                inputs=INPUTS, windows=windows, wholeSeriesCovered=sum(w['wholeSeriesCovered'] for w in windows.values()),
                coveredTargets=sum(r['originalAfterClockFilter']['covered'] for w in windows.values() for r in w['targets']),
                verifiedAsOfSeries=0, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write','verify'])
    args = parser.parse_args()
    result = review()
    if args.mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as f:
            f.write(json.dumps(result, indent=2, allow_nan=False)+'\n')
    else:
        require(json.loads(REPORT.read_bytes()) == result, 'Frozen pilot report differs')
    print('Maps:',result['coveredTargets'],'whole series:',result['wholeSeriesCovered'])
