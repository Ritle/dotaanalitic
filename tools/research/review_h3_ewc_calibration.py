"""Replay the four sources registered for the EWC calibration pilot."""

import argparse
import json
from pathlib import Path

from review_h3_late_pilot_builds import (
    cached_receipt,
    captured_header,
    check_series,
    read_pinned,
    require,
    save,
    sha,
)

PLAN = (
    'docs/evidence/s3-04-h3-ewc-calibration-plan.json',
    '3e0c35740dfee20c29450e91b85f7e3be4199b1f0242b62c10e4fe7d9b9eaa06',
)
BUNDLE = Path('.tools/h3-ewc-calibration-prefixes.json')
REPORT = Path('docs/evidence/s3-04-h3-ewc-calibration-builds.json')
FORMAT = 'h3-ewc-calibration-prefixes-v1'


def run(mode):
    plan = read_pinned(*PLAN)
    require(
        plan['scope'] == 'exposed_development_only' and plan['window'] == 'calibration', 'Unexpected cohort'
    )
    pilot = dict(name=plan['event'], **plan['pilot'])
    ids = pilot['requiredHeaderIds']
    require(
        ids == pilot['earlierMatchIds'] + pilot['targetMatchIds']
        and ids == [m['matchId'] for m in plan['requestedMaps']]
        and len(set(ids)) == 4,
        'Unexpected replay selection',
    )
    history = plan['inputs']['history']
    maps = {m['matchId']: m for m in read_pinned(*history)['maps'] if m['matchId'] in ids}
    for row in plan['requestedMaps']:
        require(row == {k: maps[row['matchId']][k] for k in row}, 'Historical map differs from plan')
    if mode == 'capture':
        require(not BUNDLE.exists(), 'Frozen replay bundle already exists')
        cache = Path('.tools/h3-late-pilot-header-cache')
        cache.mkdir(exist_ok=True)
        receipts = {i: cached_receipt(cache, i, maps[i], int(plan['providerLeagueId'])) for i in ids}
        save(BUNDLE, dict(format=FORMAT, planSha256=PLAN[1], receipts=receipts))
        return

    frozen = json.loads(REPORT.read_bytes()) if mode == 'verify' else None
    bundle = (
        read_pinned(BUNDLE, frozen['bundleSha256']) if mode == 'verify' else json.loads(BUNDLE.read_bytes())
    )
    require(
        bundle['format'] == FORMAT
        and bundle['planSha256'] == PLAN[1]
        and set(bundle['receipts']) == set(ids),
        'Wrong replay bundle',
    )
    headers = {i: captured_header(i, maps[i], bundle['receipts'][i]) for i in ids}
    series = check_series(pilot, maps, {i: h['serverBuild'] for i, h in headers.items()})
    before = []
    for target in series['targets']:
        counts = target['pairsBeforeBuildCheck']
        before.append(
            dict(
                matchId=target['matchId'],
                priorMaps=len(pilot['earlierMatchIds']),
                allyA=counts['radiantAlly'],
                allyB=counts['direAlly'],
                enemy=counts['opposing'],
            )
        )
    require(before == plan['coverage'], 'Unfiltered pair counts differ from registered plan')
    report = dict(
        format='h3-ewc-calibration-builds-v1',
        scope=plan['scope'],
        window=plan['window'],
        providerLeagueId=plan['providerLeagueId'],
        planSha256=PLAN[1],
        historySha256=history[1],
        bundleSha256=sha(BUNDLE.read_bytes()),
        headers=headers,
        series=series,
        canonicalPatch=None,
        observedBeforeTargets=False,
        trainingPerformed=False,
    )
    if mode == 'verify':
        require(frozen == report, 'Offline audit differs')
    else:
        save(REPORT, report)
    print(json.dumps(series))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    run(parser.parse_args().mode)
