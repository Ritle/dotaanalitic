"""Replay the first 17 Wallachia 9 drafts with archived base client statistics."""
import argparse
import hashlib
import json
import re
from collections import Counter
from datetime import datetime
from pathlib import Path
from statistics import mean

PILOT = 'docs/evidence/s3-04-h3-wallachia-archive-pilot.json'
CAPTURE = '.tools/s304-dataset-capture-final.json'
SOURCES = '.tools/h3-wallachia-client-6934-sources.json'
REPORT = 'docs/evidence/s3-04-h3-wallachia-client-stats.json'
FIELDS = {'move_speed': 'MovementSpeed', 'attack_range': 'AttackRange'}
TOKEN = re.compile(r'\s+|//[^\n]*|"(?:\\.|[^"\\])*"|[{}]|[^\s{}"]+')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_pinned(path, digest):
    data = Path(path).read_bytes()
    require(hashlib.sha256(data).hexdigest() == digest, f'SHA-256 mismatch: {path}')
    return json.loads(data)


def client_stats(text, name, hero_id):
    tokens = []
    offset = 0
    for token in TOKEN.finditer(text):
        require(token.start() == offset, 'Invalid quoted token')
        offset = token.end()
        value = token.group()
        if not value.isspace() and not value.startswith('//'):
            tokens.append(value)
    require(offset == len(text), 'Incomplete final token')
    require(tokens[:4] == ['"DOTAHeroes"', '{', f'"{name}"', '{'], f'Unexpected hero root: {name}')
    index, values = 4, {}
    while index < len(tokens) and tokens[index] != '}':
        key = tokens[index]
        require(key not in ('{', '}') and index + 1 < len(tokens), 'Invalid hero field')
        value = tokens[index + 1]
        index += 2
        if value == '{':
            depth = 1
            while depth and index < len(tokens):
                depth += (tokens[index] == '{') - (tokens[index] == '}')
                index += 1
            require(depth == 0, 'Unclosed nested field')
        elif key in ('"HeroID"', '"MovementSpeed"', '"AttackRange"'):
            require(key not in values and re.fullmatch(r'"[1-9][0-9]*"', value),
                    f'Invalid or duplicate {name} {key}')
            values[key] = int(value[1:-1])
        else:
            require(value != '}', 'Missing field value')
    require(tokens[index:] == ['}', '}'], 'Invalid end of hero file')
    require(values.get('"HeroID"') == hero_id, f'Unexpected hero ID: {name}')
    return {field: values.get(f'"{key}"') for field, key in FIELDS.items()}


def as_instant(timestamp):
    return datetime.fromisoformat(timestamp.replace('Z', '+00:00'))


def build_report():
    inputs = {PILOT: '7fb44ea7fd65ec9bd52696d2f94b01d37f781ec3d8de152a2e20249c54f59425',
              SOURCES: 'd6afd831d85495a28563407c2c5e4fd3c6e76b4fd4d78568a962694db34d2af4'}
    pilot = read_pinned(PILOT, inputs[PILOT])
    source = read_pinned(SOURCES, inputs[SOURCES])
    march = pilot['sources'][0]
    catalogue_path = f".tools/h3-sept-pilot-{march['revision']}.json"
    inputs.update({CAPTURE: pilot['inputs'][CAPTURE], catalogue_path: march['sha256']})
    catalogue = read_pinned(catalogue_path, inputs[catalogue_path])
    drafts = read_pinned(CAPTURE, inputs[CAPTURE])['heroes']
    by_id = {row['matchId']: row['players'] for row in drafts}
    require(len(by_id) == len(drafts), 'Duplicate draft')
    cohort = [row for row in pilot['maps'] if row['revision'] == march['revision']]
    require(len(cohort) == 17 == len({row['matchId'] for row in cohort}), 'Unexpected cohort')
    commits = json.loads(source['commitsJson'])
    times = [as_instant(c['commit']['committer']['date']) for c in commits]
    require(times == sorted(times, reverse=True), 'Unsorted client history')
    directory = {e['name']: e for e in json.loads(source['directoryJson'])}
    revision = source['revision']
    selected = next(c for c in commits if c['sha'] == revision)
    for row in cohort:
        prior = next(c for c in commits if as_instant(c['commit']['committer']['date']) < as_instant(row['startedAt']))
        require(prior['sha'] == revision, 'Archive revision outside map cutoff')

    hero_counts = Counter(p['hero_id'] for row in cohort for p in by_id[row['matchId']])
    require(len(hero_counts) == len(source['files']) == 59, 'Unexpected hero inventory')
    heroes = {}
    for hero_id, count in sorted(hero_counts.items()):
        card = catalogue[str(hero_id)]
        require(card['id'] == hero_id, 'Catalogue identity mismatch')
        name = card['name']
        filename = name + '.txt'
        text = source['files'][filename]
        data = text.encode('utf8')
        entry = directory[filename]
        require(entry['type'] == 'file' and entry['path'] == 'dota/scripts/npc/heroes/' + filename and
                entry['download_url'] == f"https://raw.githubusercontent.com/dotabuff/d2vpkr/{revision}/{entry['path']}",
                'Unexpected source file')
        blob = hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()
        require(entry['sha'] == blob and entry['size'] == len(data), f'Client blob mismatch: {filename}')
        heroes[hero_id] = {'heroId': hero_id, 'name': name, 'picks': count, 'blob': blob,
                           'catalogue': {f: card[f] for f in FIELDS}, 'client': client_stats(text, name, hero_id)}

    maps = []
    for row in cohort:
        picks = sorted(by_id[row['matchId']], key=lambda p: p['player_slot'])
        require([p['player_slot'] for p in picks] == [0,1,2,3,4,128,129,130,131,132] and
                len({p['hero_id'] for p in picks}) == 10, 'Invalid draft slots or duplicate hero')
        sides = {}
        for side, five in [('radiant', picks[:5]), ('dire', picks[5:])]:
            side_stats = {}
            for key, old_key in [('move_speed', 'meanMoveSpeed'), ('attack_range', 'meanAttackRange')]:
                values = [heroes[p['hero_id']]['client'][key] for p in five]
                old = mean(heroes[p['hero_id']]['catalogue'][key] for p in five)
                require(old == row[side][pilot['profileFields'].index(old_key)], 'Prior mean mismatch')
                new = None if None in values else mean(values)
                side_stats[key] = {'catalogue': old, 'client': new}
            sides[side] = side_stats
        maps.append({'matchId': row['matchId'], 'seriesId': row['seriesId'], 'startedAt': row['startedAt'], **sides})

    counts = {}
    changed_maps = set()
    for key in FIELDS:
        differing = [h['heroId'] for h in heroes.values() if h['client'][key] is not None and
                     h['client'][key] != h['catalogue'][key]]
        different_ids = {m['matchId'] for m in maps for side in ('radiant','dire') if
                         m[side][key]['client'] is not None and m[side][key]['client'] != m[side][key]['catalogue']}
        changed_maps.update(different_ids)
        counts[key] = {'differentHeroIds': differing, 'affectedPicks': sum(hero_counts[i] for i in differing),
                       'missingHeroIds': [i for i,h in heroes.items() if h['client'][key] is None],
                       'mapsWithBothSides': sum(all(m[s][key]['client'] is not None for s in ('radiant','dire')) for m in maps),
                       'mapsWithChangedSideMean': len(different_ids)}
    return {'format': 'wallachia-9-client-base-stats-v1', 'inputs': inputs, 'archiveRevision': revision,
            'archiveCommitAt': selected['commit']['committer']['date'], 'archiveClient': selected['commit']['message'].strip(),
            'sourceBundleAssembledAt': source['assembledAt'], 'scope': 'previously_exposed_development_descriptive',
            'canonicalPatchId': None, 'deployable': False, 'trainingPerformed': False,
            'counts': counts, 'mapsWithAnyChangedSideMean': len(changed_maps), 'heroes': list(heroes.values()), 'maps': maps}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    mode = parser.parse_args().mode
    result = build_report()
    if mode == 'verify':
        require(result == json.loads(Path(REPORT).read_bytes()), 'Report differs')
    else:
        with Path(REPORT).open('x', encoding='utf8', newline='\n') as output:
            json.dump(result, output, ensure_ascii=False, indent=2, allow_nan=False)
            output.write('\n')
    print(result['counts'], result['mapsWithAnyChangedSideMean'])
