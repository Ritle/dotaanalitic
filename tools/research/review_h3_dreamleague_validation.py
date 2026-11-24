"""Check all registered single-witness DreamLeague 29 series in the H3 validation window."""

import argparse
import json
from pathlib import Path

from review_h3_late_pilot_builds import (
    HISTORY,
    PLAN,
    cached_receipt,
    captured_header,
    check_series,
    read_pinned,
    require,
    save,
    sha,
)

FIRST = (
    'docs/evidence/s3-04-h3-late-pilot-builds.json',
    '01cd1bb811a83b886526f531de1b090631fa69460a8b07acd3c3af1be758f2ab',
)
BUNDLE = Path('.tools/h3-dreamleague29-validation-prefixes.json')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague29-validation.json')
FORMAT = 'h3-dreamleague29-validation-prefixes-v1'


def validation_plan(plan, first):
    require(
        first['planSha256'] == PLAN[1] and first['scope'] == plan['scope'] == 'exposed_development_only',
        'Unexpected cohort',
    )
    (window,) = [p for p in plan['periods'] if p['window'] == 'validation']
    (event,) = [e for e in window['events'] if e['providerLeagueId'] == '19696']
    pilots = [dict(name=event['name'], **p) for p in event['commonWitnessSeries']]
    ids = {i for p in pilots for i in [p['earlierMatchId'], *p['targetMatchIds']]}
    require(
        len(pilots) == window['commonWitnessSeries'] == 3
        and ids == set(window['uniqueHeadersForOneWitnessCandidates']),
        'Incomplete validation series',
    )
    old_ids = ids & first['headers'].keys()
    new_ids = sorted(ids - old_ids)
    require(
        old_ids == set(window['firstPilot']['requiredHeaderIds']) and len(new_ids) == 6,
        'Unexpected set of replay requests',
    )
    return event, pilots, old_ids, new_ids


def run(mode):
    plan = read_pinned(*PLAN)
    first = read_pinned(*FIRST)
    event, pilots, old_ids, new_ids = validation_plan(plan, first)
    maps = {m['matchId']: m for m in read_pinned(*HISTORY)['maps']}
    if mode == 'capture':
        require(not BUNDLE.exists(), 'Frozen bundle already exists')
        cache = Path('.tools/h3-late-pilot-header-cache')
        cache.mkdir(exist_ok=True)
        receipts = {i: cached_receipt(cache, i, maps[i], int(event['providerLeagueId'])) for i in new_ids}
        save(BUNDLE, dict(format=FORMAT, planSha256=PLAN[1], firstAuditSha256=FIRST[1], receipts=receipts))
        return
    frozen = json.loads(REPORT.read_bytes()) if mode == 'verify' else None
    bundle = (
        read_pinned(BUNDLE, frozen['bundleSha256']) if frozen is not None else json.loads(BUNDLE.read_bytes())
    )
    require(
        bundle['format'] == FORMAT
        and bundle['planSha256'] == PLAN[1]
        and bundle['firstAuditSha256'] == FIRST[1]
        and set(bundle['receipts']) == set(new_ids),
        'Replay bundle differs from frozen selection',
    )
    headers = {i: first['headers'][i] for i in sorted(old_ids)}
    headers.update({i: captured_header(i, maps[i], bundle['receipts'][i]) for i in new_ids})
    builds = {i: h['serverBuild'] for i, h in headers.items()}
    series = [check_series(p, maps, builds) for p in pilots]
    require(first['periods']['validation'] in series, 'First series differs from published audit')
    targets = [target for row in series for target in row['targets']]
    require(len({t['matchId'] for t in targets}) == len(targets), 'Overlapping validation series')
    report = dict(
        format='h3-dreamleague29-validation-v1',
        scope=plan['scope'],
        window='validation',
        providerLeagueId=event['providerLeagueId'],
        planSha256=PLAN[1],
        historySha256=HISTORY[1],
        firstAuditSha256=FIRST[1],
        bundleSha256=sha(BUNDLE.read_bytes()),
        reusedHeaderIds=sorted(old_ids),
        newHeaderIds=new_ids,
        headers=headers,
        series=series,
        seriesCount=len(series),
        targetCount=len(targets),
        coveredSeries=sum(s['wholeSeriesCovered'] for s in series),
        coveredTargets=sum(t['status'] == 'covered' for t in targets),
        canonicalPatch=None,
        observedBeforeTargets=False,
        trainingPerformed=False,
    )
    if mode == 'verify':
        require(report == frozen, 'Offline audit differs')
    else:
        save(REPORT, report)
    print(json.dumps(series))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    run(parser.parse_args().mode)
