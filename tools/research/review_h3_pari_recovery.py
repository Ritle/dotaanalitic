"""Read-only VPS replay. Emit a separate development delta, never write the queue."""
from copy import deepcopy
import argparse
from hashlib import sha256
import json
from pathlib import Path
import sys

from h3_discovery_admission import ROOT, canonical, digest, extend, require
from run_h3_discovery import registry_guard

RECOVERY = '50bd643cf748cc3c5d3056a28d1f1f04648fa6337b3bc2f1a2dc3e6d63924efc'
BASE = 'da62454d924c07b98116cc93ea66fb9182314625fa7d2917912d7b5bdce691b3'
DELTA = '18ee446a690fcc467d5b424fac39a558e0f44adf3ac864530b0587a68b26e44e'


def delta(previous, rebuilt, recovery):
    require(digest(previous) == BASE and previous['featureOrder'] == rebuilt['featureOrder']
            and not any(rebuilt[k] for k in ('trainingPerformed', 'independentTestPerformed',
                                              'strictEligibleMaps', 'deployable')), 'Unexpected base or scope')
    old = {r['matchId']: r for r in previous['rows']}
    rows = {r['matchId']: r for r in rebuilt['rows']}
    require(len(rows) == len(rebuilt['rows']) and all(rows.get(k) == v for k, v in old.items()),
            'Duplicate or changed prior map')
    groups = recovery['additions']
    proofs = rebuilt['additions']
    require(set(proofs) == set(previous['additions']) | set(groups)
            and all(proofs[k] == v for k, v in previous['additions'].items()), 'Prior proof drift')
    new = [r for r in rebuilt['rows'] if r['matchId'] not in old]
    require(len(new) == 8 and len(groups) == 3 and
            len({r['seriesKey'] for r in rebuilt['rows']}) == rebuilt['common']['wholeSeries'] == 23
            and rebuilt['common']['maps'] == len(rows) == 52, 'Incomplete extension')
    for sid, group in groups.items():
        targets = proofs[sid]['targets']
        require([r['matchId'] for r in new if r['seriesKey'] == group['seriesKey']] ==
                [m['matchId'] for m in group['maps']] and set(targets) == {m['matchId'] for m in group['maps']},
                'Partial series')
        for m in group['maps']:
            r = rows[m['matchId']]
            proof = targets[m['matchId']]
            require(r['inputs'][:2] == m['h2'] and r['serverBuild'] == m['build'] and r['teamASide'] == m['teamASide']
                    and r['startedAt'] == m['startedAt'] and proof['openDota'] == m['openDota']
                    and proof['replay'] == m['replay'], 'Target binding differs')
    return dict(format='h3-pari-development-delta-v1', scope='conditional_previously_exposed_development',
                window='development_test', baseSha256=BASE, recoveryFileSha256=RECOVERY,
                combinedRowsSha256=digest(rebuilt['rows']), featureOrder=rebuilt['featureOrder'],
                previousCommon=previous['common'], common=rebuilt['common'], rows=new,
                additions={sid: proofs[sid] for sid in groups}, missingMaps=rebuilt['missingMaps'],
                missingSeries=rebuilt['missingSeries'], strictEligibleMaps=0, trainingPerformed=False,
                independentTestPerformed=False, deployable=False)


def replay(state, raw):
    require(sha256(raw).hexdigest() == RECOVERY, 'Unrecognized reconstruction')
    recovery = json.loads(raw)
    queue = json.loads((state / 'queue.json').read_bytes())
    guard = registry_guard({r['series']: r for r in queue['series']})
    require(set(guard['eligible']) == {r['series'] for r in queue['series']}
            and queue['sources']['20395']['bracketSha256'] == recovery['sources']['bracket']
            and queue['lateDevelopmentSha256'] == BASE, 'Recheck permissions or base')
    progress = json.loads((state / 'progress.json').read_bytes())
    results = {}
    for r in queue['series']:
        key = digest({k: r[k] for k in ('series', 'league', 'maps', 'start', 'teams', 'seriesType')})
        results.update(progress.get(key, {}))
    source = json.loads((ROOT / 'h3-late-inputs.json').read_bytes())
    require(digest(source) == queue['lateDevelopment']['projectionSha256']
            and source['inputs']['h2'] == recovery['sources']['h2']
            and source['featureOrder']['H2'] == recovery['featureOrder']
            and set(source['allowed']).isdisjoint(recovery['additions']), 'Invalid H2 extension')
    source['allowed'].update(recovery['additions'])
    rebuilt = extend(state, deepcopy(queue), results, source, ROOT / 'h3-kernel.mjs')
    return delta(queue['lateDevelopment'], rebuilt, recovery)


def materialize(evidence):
    base = json.loads((evidence / 's3-04-h3-pari-late-extension.json').read_bytes())
    raw = (evidence / 's3-04-h3-pari-h2-recovery.json').read_bytes()
    extra = json.loads((evidence / 's3-04-h3-pari-development-delta.json').read_bytes())
    require(digest(base) == BASE and sha256(raw).hexdigest() == RECOVERY and digest(extra) == DELTA,
            'Unrecognized PARI snapshot')
    combined = dict(extra, format='h3-pari-supplemented-development-v1', deltaSha256=DELTA,
                    rows=sorted(base['rows'] + extra['rows'], key=lambda r: (r['startedAt'], r['matchId'])),
                    additions={**base['additions'], **extra['additions']}, baseInputs=base['inputs'])
    require(digest(combined['rows']) == extra['combinedRowsSha256']
            and delta(base, combined, json.loads(raw)) == extra, 'Inconsistent PARI snapshot')
    return combined


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--offline-output', type=Path)
    mode.add_argument('--replay-cache', action='store_true')
    args = parser.parse_args()
    if args.replay_cache:
        sys.stdout.buffer.write(canonical(replay(Path.cwd(), sys.stdin.buffer.read(128 * 1024))))
    else:
        table = materialize(Path('docs/evidence'))
        with args.offline_output.open('xb') as f:
            f.write(canonical(table))
        print(json.dumps(dict(**table['common'], sha256=digest(table))))
