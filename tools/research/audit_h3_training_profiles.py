"""Replay retrospective client-profile coverage on the frozen H2 train/calibration maps."""
import argparse
import base64
import gzip
import hashlib
import json
from collections import Counter, defaultdict
from pathlib import Path
from statistics import mean

from audit_wallachia_client_stats import CAPTURE, FIELDS, TOKEN, as_instant, client_stats, read_pinned, require
from audit_wallachia_full_client import select_commit

PRIOR = 'docs/evidence/s3-04-h3-development-coverage.json'
SOURCE = '.tools/h3-windows-client-sources.json'
REPORT = 'docs/evidence/s3-04-h3-training-profiles.json'
DATASET = '.tools/s304-hero-dataset-r1/dataset.json'
INVENTORY = '.tools/s304-final.json'
META = '.tools/s304-r2-metadata-r1.json'
CATALOGUE = 'docs/evidence/s3-04-hero-profile-catalogue-20261123.json'
WINDOWS = ('train', 'calibration')
SUPPLEMENT = '.tools/h3-validation-client-sources.json'


def client_profiles(text, identities):
    """Read direct children of DOTAHeroes; bracket characters in comments/strings are data."""
    tokens = []
    offset = 0
    for token in TOKEN.finditer(text):
        require(token.start() == offset, 'Invalid client token')
        offset = token.end()
        if not token.group().isspace() and not token.group().startswith('//'):
            tokens.append(token)
    require(offset == len(text) and [t.group() for t in tokens[:2]] == ['"DOTAHeroes"', '{'],
            'Invalid client root')
    profiles = {}
    i = 2
    while i + 1 < len(tokens):
        key, value = tokens[i:i + 2]
        require(key.group() not in ('{', '}') and value.group() != '}', 'Invalid root field')
        i += 2
        if value.group() != '{':
            continue
        depth = 1
        while depth and i < len(tokens):
            brace = tokens[i].group()
            depth += (brace == '{') - (brace == '}')
            i += 1
        require(depth == 0, 'Unclosed hero block')
        name = key.group().strip('"')
        if name in identities:
            hero = identities[name]
            require(hero not in profiles, 'Duplicate hero identity')
            section = text[key.start():tokens[i - 1].end()]
            profiles[hero] = client_stats('"DOTAHeroes" { ' + section + ' }', name, hero)
    require(i == len(tokens) - 1 and tokens[i].group() == '}', 'Invalid end of client root')
    return profiles


def side_means(players, profiles):
    ordered = sorted(players, key=lambda p: p['player_slot'])
    ids = [p['hero_id'] for p in ordered]
    require([p['player_slot'] for p in ordered] == [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
            and len(set(ids)) == 10, 'Invalid draft')
    sides = {}
    for name, five in [('radiant', ids[:5]), ('dire', ids[5:])]:
        sides[name] = {}
        for field in FIELDS:
            values = [profiles.get(hero, {}).get(field) for hero in five]
            sides[name][field] = None if None in values else mean(values)
    return sides


def count_coverage(ids, groups):
    whole = [group for group in groups.values() if group <= ids]
    return {'maps': len(ids), 'wholeObservedSeries': len(whole), 'mapsInWholeSeries': sum(map(len, whole))}


def index(rows):
    result = {r['matchId']: r for r in rows}
    require(len(result) == len(rows), 'Duplicate match ID')
    return result


def build_report(*, validation=False):
    inputs = {PRIOR: '3e99815196c5af863180ec0a76cb29295793716ae63fcbdd8aedc5e4aae0a6a5',
              SOURCE: 'aff6b0f59bbdb174305c54b69bcddc4f774d27b17ed03c7a8dcd9222ca7ebafa'}
    prior = read_pinned(PRIOR, inputs[PRIOR])
    archive = read_pinned(SOURCE, inputs[SOURCE])
    windows = ('validation',) if validation else WINDOWS
    if validation:
        inputs[SUPPLEMENT] = 'fa63e72950c5cd014daf45f32e614571ec77dfdaade356f9fea29dee4a9beadd'
        extra = read_pinned(SUPPLEMENT, inputs[SUPPLEMENT])
        require(all(extra[k] == archive[k] for k in ('repository', 'path')) and
                archive['files'].keys().isdisjoint(extra['files']), 'Invalid supplemental archive')
        require(as_instant(extra['assembledAt']) >= as_instant(archive['assembledAt']), 'Invalid capture order')
        archive['assembledAt'] = extra['assembledAt']
        archive['files'].update(extra['files'])
    def load(path):
        inputs[path] = prior['inputs'][path]
        return read_pinned(path, inputs[path])
    dataset = load(DATASET)
    require(dataset['independentTest'] is False and dataset['syntheticOnly'] is False, 'Wrong cohort')
    inventory = index(load(INVENTORY)['maps'])
    drafts = index(load(CAPTURE)['heroes'])
    meta = index(load(META))
    identities = {h['name']: h['id'] for h in load(CATALOGUE)['heroes']}
    groups = defaultdict(set)
    for m in meta.values():
        if m['seriesProvider'] and m['sourceSeriesId']:
            key = json.dumps([m['seriesProvider'], m['sourceSeriesId']], separators=(',', ':'))
            groups[key].add(m['matchId'])
    targets = [row for row in index(dataset['rows']).values() if row['nominalWindow'] in windows]
    eligible = [r for r in targets if r['pairedEligible']]
    commits = json.loads(archive['historyJson'])
    dates = [as_instant(c['commit']['committer']['date']) for c in commits]
    starts = [as_instant(r['startedAt']) for r in eligible]
    require(dates == sorted(set(dates), reverse=True) and dates[-1] < min(starts) and
            max(starts) <= as_instant(archive['historyUntil']) < as_instant(archive['assembledAt']),
            'Ambiguous or incomplete revision history')
    revisions = {row['matchId']: select_commit(commits, row['startedAt']) for row in eligible}
    needed = set(revisions.values())
    if validation:
        require(extra['files'].keys() <= needed <= archive['files'].keys(), 'Missing or unused supplement')
    else:
        require(needed == archive['files'].keys(), 'Missing or unused revision')
    profiles = {}
    for rev, entry in archive['files'].items():
        if rev not in needed:
            continue
        data = gzip.decompress(base64.b64decode(entry['gzipBase64'], validate=True))
        require(hashlib.sha256(data).hexdigest() == entry['sha256'], 'Raw source checksum mismatch')
        profiles[rev] = client_profiles(data.decode('utf-8-sig'), identities)
    maps = []
    for row in eligible:
        mid, key = row['matchId'], row['seriesKey']
        require(key is None or mid in groups[key], 'Series membership mismatch')
        m = inventory[mid]
        require(m['finalHeroes'] and m['sourceHeroesAgree'] and m['canonicalPatchId'] is None,
                'Draft or patch differs from frozen audit')
        require(row['teamASide'] in ('radiant', 'dire'), 'Missing side assignment')
        sides = side_means(drafts[mid]['players'], profiles[revisions[mid]])
        maps.append({k: row[k] for k in ('matchId', 'seriesKey', 'nominalWindow', 'startedAt', 'teamASide')} |
                    {'revision': revisions[mid], **sides})
    partitions = {}
    for window in windows:
        members = [r for r in maps if r['nominalWindow'] == window]
        baseline = count_coverage({r['matchId'] for r in members}, groups)
        reference = next(p for p in prior['partitions'] if p['window'] == window)
        require(baseline == reference['counts']['h2'], 'H2 denominator differs')
        complete = {r['matchId'] for r in members if all(v is not None for side in ('radiant', 'dire')
                                                        for v in r[side].values())}
        partitions[window] = {'targets': reference['targets'], 'pairedH2': baseline,
                              'archivedProfiles': count_coverage(complete, groups),
                              'strictProfiles': count_coverage(set(), groups)}
    usage = Counter(revisions.values())
    scope = 'retrospective_H2_development_' + ('validation' if validation else 'train_and_calibration')
    return {'format': 'h3-training-profile-coverage-v1', 'inputs': inputs, 'sourcePath': archive['path'],
            'assembledAt': archive['assembledAt'], 'seriesBasis': prior['seriesBasis'],
            'scope': scope, 'trainingPerformed': False,
            'strictBlockers': ['source_captured_after_all_cutoffs', 'no_target_canonical_patch'],
            'partitions': partitions, 'revisions': [
                {'revision': c['sha'], 'committedAt': c['commit']['committer']['date'],
                 'rawSha256': archive['files'][c['sha']]['sha256'], 'maps': usage[c['sha']]}
                for c in reversed(commits) if c['sha'] in usage], 'maps': maps}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    args = parser.parse_args()
    result = build_report()
    if args.mode == 'write':
        header = {k: v for k, v in result.items() if k != 'maps'}
        with Path(REPORT).open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(header, indent=2)[:-2] + ',\n  "maps": [\n')
            out.write(',\n'.join('    ' + json.dumps(m) for m in result['maps']) + '\n  ]\n}\n')
    else:
        require(json.loads(Path(REPORT).read_bytes()) == result, 'Report differs')
    print(json.dumps(result['partitions']))
