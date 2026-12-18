"""Python 3.14 replay of pinned pre-series inputs. Emit only per-side aggregates over stdout."""
import argparse
import json
from pathlib import Path
import subprocess

import build_h3_development_tables as replay
from audit_wallachia_client_stats import read_pinned, require

E = Path('docs/evidence')
BRIDGE = Path('tools/research/h3-pair-coverage.mts')
PREVIOUS = '6a39e95bf7179c7599673c6723fb5c2d28035fdff02d11c88d854ebf8410df8a'


def project(row, maps, builds, scoped):
    mid, side = row['matchId'], row['teamASide']
    target, ids = maps[mid], row['historyIds']
    cutoff = int(row['featureHistoryCutoffAtUs'])
    require(row['window'] in ('train', 'validation') and side in ('radiant', 'dire')
            and target['isPro'] is True and target['seriesId'] != '1120991'
            and json.loads(row['seriesKey']) == ['opendota', target['seriesId']]
            and cutoff <= int(target['startedAtUs']) == replay.micros(row['startedAt'])
            and len(ids) == len(set(ids)) and mid not in ids, 'Target or history drift')
    for hid in ids:
        prior = maps[hid]
        require(prior['isPro'] is True and prior['seriesId'] and prior['seriesId'] != target['seriesId']
                and cutoff - 90 * replay.DAY_US <= int(prior['startedAtUs']) < int(prior['completedAtUs']) < cutoff,
                'Invalid pro history or cutoff')
        if hid in scoped:
            keys, ready = scoped[hid]
            require(row['seriesKey'] in keys and builds[hid] == row['serverBuild'] and ready < cutoff,
                    'External receipt outside approved scope')
    players = sorted(target['players'], key=lambda p: p['slot'])
    require([p['slot'] for p in players] == replay.SLOTS, 'Missing slot')
    # Match the original floating-point summation order within each side.
    teams = [sorted(p['heroId'] for p in players if (p['slot'] >= 128) == dire) for dire in (False, True)]
    if side == 'dire':
        teams.reverse()
    return dict(matchId=mid, teams=teams, historyIds=ids, expected=row['inputs'][2:6], coverage=row['historyCoverage'])


def reconstruct(root, legacy, final):
    h = read_pinned(E / 's3-04-h3-preliminary-plan.json', PREVIOUS)['inputs']
    train = read_pinned(E / 's3-04-h3-common-development-tables.json', h['training'])
    val = read_pinned(E / 's3-04-h3-dreamleague29-validation-extension.json', h['validation'])
    require(train['scope'] == val['scope'] == 'previously_exposed_development_only', 'Wrong cohort')
    for path in (Path(replay.__file__), BRIDGE.with_name('draft-hero-context-feature.mts'),
                 Path('packages/analytics/dist/hero-pairs.js')):
        require(replay.digest(path.read_bytes()) == train['inputs'][path.name], 'Frozen builder changed')
    ref = read_pinned(replay.PINS, h['pins'])['history']
    local = Path(ref['path'])
    source = read_pinned(local if local.is_file() else root / local, ref['sha256'])
    require(source['syntheticOnly'] is False, 'Synthetic archive')
    maps = replay.index(source['maps'])
    builds, proofs = {}, {replay.REVISION[0].name: replay.REVISION[1]}
    scoped = replay.scoped_maps(read_pinned(*replay.REVISION), legacy, final, maps, builds, proofs)
    require(all(train['inputs'][k] == v for k, v in proofs.items()), 'Wrong history revision')
    rows = [r for r in train['rows'] if r['window'] == 'train'] + val['rows']
    targets = [project(r, maps, builds, scoped) for r in rows]
    used = {hid for r in targets for hid in r['historyIds']}
    payload = dict(mode='project', targets=targets,
                   history={hid: replay.project_history(maps[hid]) for hid in sorted(used)})
    result = subprocess.run(['node', '--experimental-strip-types', str(BRIDGE)], text=True,
                            input=json.dumps(payload, allow_nan=False), capture_output=True, timeout=90, check=True)
    return dict(rows=json.loads(result.stdout), uniqueHistoryMaps=len(used), externalHistoryMaps=len(used & scoped.keys()))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive-root', type=Path, default=Path('.'))
    parser.add_argument('--legacy', type=Path, default=Path('.tools/h3-birmingham-1077862-pc2'))
    parser.add_argument('--final', type=Path, default=Path('.tools/h3-final-history'))
    args = parser.parse_args()
    print(json.dumps(reconstruct(args.archive_root, args.legacy, args.final), allow_nan=False))
