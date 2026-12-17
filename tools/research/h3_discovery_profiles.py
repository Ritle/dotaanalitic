"""Check archived client values and capability tags for a discovered Dota build."""
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
import zlib
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from audit_h3_training_profiles import client_profiles
from audit_wallachia_client_stats import client_stats
from collect_h3_replay_batch import TemporaryFailure, canonical, provider_error, require, utc_now, write_atomic
from review_h3_dreamleague_6791 import verify_client

TRACKER = 'SteamTracking/GameTracking-Dota2'
CLIENT = 'dotabuff/d2vpkr'
TAGS = 'odota/dotaconstants'


def fetch(url, limit):
    try:
        with urlopen(Request(url, headers={'User-Agent': 'dotaanalitic-research'}), timeout=18) as response:
            require(response.status == 200 and response.geturl() == url, 'Unexpected archive response')
            data = response.read(limit + 1)
            require(0 < len(data) <= limit, 'Invalid archive size')
            return data
    except HTTPError as exc:
        if exc.code == 403 and exc.headers.get('X-RateLimit-Remaining') == '0':
            raise TemporaryFailure('Archive quota', exc.headers.get('Retry-After') or '3600') from exc
        provider_error(exc.code, exc.headers.get('Retry-After'))
    except (TimeoutError, ConnectionError, URLError) as exc:
        raise TemporaryFailure(type(exc).__name__) from exc


def archive(cache, url, limit, pins):
    name = 'archive-' + sha256(url.encode()).hexdigest()
    path = cache.cache / (name + '.bin')

    def capture():
        data = fetch(url, limit)
        write_atomic(path, data)
        return canonical(dict(url=url, fetchedAt=utc_now(), sha256=sha256(data).hexdigest()))

    def checked(receipt):
        require(receipt['url'] == url and 0 < path.stat().st_size <= limit, 'Archive binding differs')
        data = path.read_bytes()
        require(sha256(data).hexdigest() == receipt['sha256'], 'Archive hash differs')
        return data

    data, pins[url] = cache.receipt(name, 'github', capture, checked)
    return data


def revision(cache, repo, path, cutoff, build, pins):
    # Share one immutable lookup per UTC week, but enforce the individual series cutoff.
    end = (cutoff // 604800 + 1) * 604800
    until = datetime.fromtimestamp(end, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    query = urlencode(dict(path=path, until=until, per_page=50))
    url = f'https://api.github.com/repos/{repo}/commits?{query}'
    candidates = []
    for row in json.loads(archive(cache, url, 2 * 1024**2, pins)):
        commit = row['commit']
        published = commit['committer']['date']
        when = datetime.fromisoformat(published)
        require(when.tzinfo is not None, 'Missing archive timezone')
        if when.timestamp() >= cutoff:
            continue
        if repo == TRACKER and not commit['message'].startswith(build + ' |'):
            continue
        if repo == CLIENT and commit['message'] != 'Client ' + build:
            continue
        require(re.fullmatch('[a-f0-9]{40}', row['sha']), 'Invalid archive revision')
        candidates.append((when, row['sha'], published))
    require(candidates, 'No matching revision before cutoff')
    _, sha, date = max(candidates)
    return dict(revision=sha, publishedAt=date)


def split_values(text, package, tags, hero_ids, read_hero):
    includes = set(re.findall(r'^#base\s+"heroes/(npc_dota_hero_[a-z0-9_]+)\.txt"\s*$', text, re.M))
    entries = {}
    for name, crc, size in re.findall(
            rb'^scripts/npc/heroes/(npc_dota_hero_[a-z0-9_]+)\.txt CRC:([a-fA-F0-9]+) size:([0-9]+)\s*$',
            package, re.M):
        require(name.decode() not in entries, 'Duplicate client entry')
        entries[name.decode()] = (int(crc, 16), int(size))
    values = {}
    for hero in sorted(hero_ids):
        name = tags[str(hero)]['name']
        require(name in includes and name in entries, 'Hero missing in build')
        raw = read_hero('dota/scripts/npc/heroes/' + name + '.txt')
        require((zlib.crc32(raw), len(raw)) == entries[name], 'Hero resource differs from build')
        values[hero] = client_stats(raw.decode('utf-8-sig'), name, hero)
    return values


def load_profile(cache, build, cutoff, hero_ids):
    require(re.fullmatch('[1-9][0-9]{0,8}', build), 'Unexpected server build')
    pins = {}
    tracker = revision(cache, TRACKER, 'game/dota/steam.inf', cutoff, build, pins)
    client = revision(cache, CLIENT, 'dota/steam.inf', cutoff, build, pins)
    catalogue = revision(cache, TAGS, 'build/heroes.json', cutoff, build, pins)

    def raw(repo, ref, path, mb=2):
        url = f"https://raw.githubusercontent.com/{repo}/{ref['revision']}/{path}"
        return archive(cache, url, mb * 1024**2, pins)

    version = raw(TRACKER, tracker, 'game/dota/steam.inf')
    package = raw(TRACKER, tracker, 'game/dota/pak01_dir.txt', 48)
    heroes = raw(CLIENT, client, 'dota/scripts/npc/npc_heroes.txt')
    resource = verify_client(version, package, heroes, build=build)
    tags = json.loads(raw(TAGS, catalogue, 'build/heroes.json'))
    names = {r['name']: r['id'] for r in tags.values()}
    require(len(names) == len(tags) and all(type(r['id']) is int and str(r['id']) == key
            for key, r in tags.items()), 'Invalid hero catalogue')
    text = heroes.decode('utf-8-sig')
    if re.search(r'^#base\s+"heroes/', text, re.M):
        values = split_values(text, package, tags, hero_ids, lambda path: raw(CLIENT, client, path))
    else:
        values = client_profiles(text, names)
    profiles = {str(hero): dict(**stats, roles=tags[str(hero)].get('roles')) for hero, stats in values.items()}
    return dict(build=build, tracker=tracker, client=client, catalogue=catalogue, resource=resource,
                receipts=pins, heroes=profiles)


def check_profile(profile, match):
    for player in match['players']:
        data = profile['heroes'].get(str(player['heroId']), {})
        roles = data.get('roles')
        if not (isinstance(roles, list) and roles and all(isinstance(role, str) and role for role in roles)
                and all(type(data.get(k)) is int and data[k] > 0 for k in ('move_speed', 'attack_range'))):
            return False
    return True
