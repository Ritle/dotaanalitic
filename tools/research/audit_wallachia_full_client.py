"""Replay descriptive base stats on all frozen Wallachia 9 development drafts."""
import argparse
import hashlib
import json
from collections import Counter
from pathlib import Path
from statistics import mean

from audit_wallachia_client_stats import (
    CAPTURE, FIELDS, PILOT, REPORT as EARLY, SOURCES, as_instant, client_stats, read_pinned, require,
)

SUPPLEMENT = '.tools/h3-wallachia-full-client-sources.json'
REPORT = 'docs/evidence/s3-04-h3-wallachia-full-client.json'
PROFILE_FIELDS = {'move_speed': 'meanMoveSpeed', 'attack_range': 'meanAttackRange'}


def blob_hash(text):
    data = text.encode('utf8')
    return hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()


def select_commit(commits, start):
    cutoff = as_instant(start)
    for row in commits:
        if as_instant(row['commit']['committer']['date']) < cutoff:
            return row['sha']
    raise ValueError('Archive history does not reach map cutoff')


def side_values(five, prior, field_index):
    result = {}
    for field, profile_field in PROFILE_FIELDS.items():
        old = mean(p['catalogue'][field] for p in five)
        require(old == prior[field_index[profile_field]], 'Side differs from frozen diagnostic')
        values = [p['client'][field] for p in five]
        result[field] = {'catalogue': old, 'client': None if None in values else mean(values)}
    return result


def build_report():
    inputs = {EARLY: '670d64a4ac7c18dafbb27c9c25e756349020f0ef4871965ff3bec6d6cb9e594d',
              SUPPLEMENT: '4209da5b6482c5c1624449e1aa36d0b075e87faa5ea0a40a24fc3cb39bd06b92'}
    early = read_pinned(EARLY, inputs[EARLY])
    inputs.update(early['inputs'])
    pilot = read_pinned(PILOT, inputs[PILOT])
    old_source = read_pinned(SOURCES, inputs[SOURCES])
    supplement = read_pinned(SUPPLEMENT, inputs[SUPPLEMENT])
    commits = json.loads(supplement['commitsJson'])
    dates = [as_instant(c['commit']['committer']['date']) for c in commits]
    require(dates == sorted(dates, reverse=True) and len(dates) == len(set(dates)), 'Ambiguous client history')
    directories = {old_source['revision']: old_source['directoryJson'], **supplement['directoryJsonByRevision']}
    trees = {sha: {e['name']: e for e in json.loads(body)} for sha, body in directories.items()}
    bodies = {blob_hash(text): text for text in old_source['files'].values()}
    require(bodies.keys().isdisjoint(supplement['blobs']), 'Duplicate archived bodies')
    for blob, text in supplement['blobs'].items():
        require(blob_hash(text) == blob, 'Corrupt supplemental blob')
        bodies[blob] = text
    catalogues = {}
    for source in pilot['sources']:
        path = f".tools/h3-sept-pilot-{source['revision']}.json"
        inputs[path] = source['sha256']
        catalogues[source['revision']] = read_pinned(path, inputs[path])
    captured = read_pinned(CAPTURE, inputs[CAPTURE])['heroes']
    drafts = {row['matchId']: row['players'] for row in captured}
    require(len(drafts) == len(captured), 'Duplicate capture ID')
    field_index = {field: i for i, field in enumerate(pilot['profileFields'])}
    known = {m['matchId']: m for m in early['maps']}
    parsed, used, maps = {}, {}, []
    revision_counts = Counter()
    for row in pilot['maps']:
        rev = select_commit(commits, row['startedAt'])
        catalogue = catalogues[row['revision']]
        picks = sorted(drafts[row['matchId']], key=lambda p: p['player_slot'])
        require([p['player_slot'] for p in picks] == [0, 1, 2, 3, 4, 128, 129, 130, 131, 132] and
                len({p['hero_id'] for p in picks}) == 10, 'Invalid map slots or duplicate hero')
        stats = []
        for pick in picks:
            hero = pick['hero_id']
            card = catalogue[str(hero)]
            require(card['id'] == hero, 'Catalogue identity mismatch')
            name = card['name']
            filename = name + '.txt'
            entry = trees[rev].get(filename)
            blob = entry['sha'] if entry else None
            if entry:
                path = 'dota/scripts/npc/heroes/' + filename
                require(entry['type'] == 'file' and entry['path'] == path and
                        entry['download_url'] == f'https://raw.githubusercontent.com/dotabuff/d2vpkr/{rev}/{path}',
                        'Invalid file reference')
            key = (hero, name, blob)
            if key not in parsed:
                if entry:
                    text = bodies[blob]
                    require(len(text.encode('utf8')) == entry['size'], 'Unexpected file size')
                    parsed[key] = client_stats(text, name, hero)
                else:
                    parsed[key] = dict.fromkeys(FIELDS)
            used.setdefault(rev, {})[hero] = blob
            stats.append({'catalogue': card, 'client': parsed[key]})
        item = {k: row[k] for k in ('matchId', 'seriesId', 'startedAt')}
        item.update(clientRevision=rev, catalogueRevision=row['revision'])
        for side, five in [('radiant', stats[:5]), ('dire', stats[5:])]:
            item[side] = side_values(five, row[side], field_index)
            if row['matchId'] in known:
                require(rev == early['archiveRevision'] and item[side] == known[row['matchId']][side],
                        'First 17 maps diverged')
        revision_counts[rev] += 1
        maps.append(item)
    ids = {m['matchId'] for m in maps}
    require(len(ids) == len(maps) == 111 and known.keys() <= ids and len(known) == 17, 'Wrong map cohort')
    def summarize(rows):
        changed = set()
        complete = {r['matchId'] for r in rows}
        by_field = {}
        for field in FIELDS:
            covered = [r for r in rows if all(r[s][field]['client'] is not None for s in ('radiant','dire'))]
            differing = [r for r in covered if any(r[s][field]['client'] != r[s][field]['catalogue'] for s in ('radiant','dire'))]
            changed.update(r['matchId'] for r in differing)
            field_ids = {r['matchId'] for r in covered}
            complete &= field_ids
            by_field[field] = {'completeMaps': len(covered), 'changedMaps': len(differing)}
        return {'maps': len(rows), 'completeMaps': len(complete), 'anyChangedMaps': len(changed), 'fields': by_field}
    return {'format': 'wallachia-full-client-stats-v1', 'inputs': inputs, 'assembledSourceAt': supplement['assembledAt'],
            'strictH3Eligible': False, 'canonicalPatchId': None, 'trainingPerformed': False,
            'coverage': {'all': summarize(maps), 'additional': summarize([m for m in maps if m['matchId'] not in known]),
                         'series': len({m['seriesId'] for m in maps}), 'heroes': len({k[0] for k in parsed})},
            'revisions': [{'revision': c['sha'], 'name': c['commit']['message'].strip(), 'commitAt': c['commit']['committer']['date'],
                           'maps': revision_counts[c['sha']], 'heroBlobs': {str(i): b for i, b in sorted(used[c['sha']].items())}}
                          for c in reversed(commits) if c['sha'] in used],
            'heroValues': [{'heroId': hero, 'name': name, 'blob': blob, **values}
                           for (hero, name, blob), values in sorted(parsed.items(), key=lambda p: (p[0][0], p[0][2] or ''))],
            'maps': maps}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    mode = parser.parse_args().mode
    result = build_report()
    if mode == 'verify':
        require(json.loads(Path(REPORT).read_bytes()) == result, 'Report differs')
    else:
        with Path(REPORT).open('x', encoding='utf8', newline='\n') as out:
            header = {k: v for k, v in result.items() if k not in ('maps', 'heroValues')}
            out.write(json.dumps(header, indent=2)[:-2])
            for key in ('heroValues', 'maps'):
                out.write(',\n  "' + key + '": [\n' + ',\n'.join('    ' + json.dumps(row) for row in result[key]) + '\n  ]')
            out.write('\n}\n')
    print(json.dumps(result['coverage']))
