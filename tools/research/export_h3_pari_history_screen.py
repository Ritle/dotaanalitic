"""Print a label-free projection for the two PARI history gaps from the VPS cache."""
import json
from pathlib import Path
import sys
from hashlib import sha256

from h3_discovery_admission import verified_map
from h3_discovery_context import validate_clock
from run_h3_discovery import canonical, digest, registry_guard, require

TARGETS = ('1161145', '1161402')


def export(state):
    queue = json.loads((state / 'queue.json').read_bytes())
    progress = json.loads((state / 'progress.json').read_bytes())
    catalog = {r['series']: r for r in queue['series'] if r['league'] == '20395'}
    guard = registry_guard(catalog)
    require(set(guard['eligible']) == set(catalog), 'PARI membership changed')
    targets = {sid: catalog[sid] for sid in TARGETS}
    mids = {mid for r in targets.values() for mid in r['maps']}
    history = {h for r in targets.values() for p in r['possibleHistory'].values() for h in p['historyIds']}
    selected = mids | history | {'9063495955'}
    maps = {}
    for sid, row in catalog.items():
        key = digest({k: row[k] for k in ('series','league','maps','start','teams','seriesType')})
        for mid in set(row['maps']) & selected:
            record = progress[key][mid]
            match = record['match']
            game = verified_map(state, mid, record)
            require(row['status'] == 'headersVerified' and match['seriesId'] == sid
                    and game['leagueid'] == 20395 and mid not in maps
                    and row['builds'][mid] == record['serverBuild'], 'Map differs')
            item = dict(series=sid, build=record['serverBuild'], openDota=match['receiptSha256'],
                        replay=record['replaySha256'], start=match['startedAtUs'])
            if mid in history | mids:
                item['heroes'] = [p['heroId'] for p in sorted(match['players'], key=lambda p:p['slot'])]
            if mid in history:
                require(all(type(p['kills']) is int for p in match['players']), 'Incomplete history')
                item['end'] = match['completedAtUs']
                path = state / 'clocks' / ('stratz-' + mid + '.json')
                if path.exists():
                    raw = path.read_bytes()
                    clock = validate_clock(json.loads(raw), match, '20395')
                    item['clock'] = dict(clock, sha256=sha256(raw).hexdigest())
            maps[mid] = item
    require(set(maps) == selected, 'Incomplete map set')
    profiles = [json.loads(p.read_bytes()) for p in (state / 'profiles').glob('profile-*.json')]
    published, = {p['tracker']['publishedAt'] for p in profiles if p['build'] == '6969'}
    return dict(guard=guard, bracket=queue['sources']['20395']['bracketSha256'], trackerPublishedAt=published,
                targets={sid: r['maps'] for sid, r in targets.items()}, maps=maps)


if __name__ == '__main__':
    sys.stdout.buffer.write(canonical(export(Path.cwd())))
