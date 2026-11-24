"""Review the balance-patch evidence for the four EWC maps without changing the patch registry."""

import argparse
from collections import Counter
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
from pathlib import Path
import re
import sys
import zlib

from review_h3_birmingham_build import HEROES, HISTORY, RELEASES, read_pinned, require, save, sha

BUILDS = (
    'docs/evidence/s3-04-h3-ewc-calibration-builds.json',
    '9ef00af6edfd3d4e05533489e6966e39f5b307e7a8968b5772420d1bdaedc6a9',
)
SOURCE = Path('.tools/h3-ewc-patch-sources.json')
REPORT = Path('docs/evidence/s3-04-h3-ewc-patch.json')
RULEBOOK = 'https://cdn.esportsworldcup.com/resources/uploads/Dota_2_at_2026_Esports_World_Cup_Rulebook_dec2d6e169.pdf'
LOC = 'resource/localization/patchnotes/patchnotes_english.txt'
NOTES = 'patchnotes/patchnotes.vdpn_c'
BUILD_REV = 'd6f1edb57876cc7ab1e8ee3dde696ba7dab41b47'
REF_REV = 'fbb9fd9f0aebfe458dfd3e9f754af6bdc7f36a6b'
DOTABUFF = 'https://raw.githubusercontent.com/dotabuff/d2vpkr/'
TRACKER = 'https://raw.githubusercontent.com/SteamTracking/GameTracking-Dota2/'


def local(name):
    return Path('.tools/h3-ewc-patch-' + name)


def indexed(version, revision):
    data = local(version + '.txt').read_bytes()
    entries = {}
    for line in data.decode().splitlines():
        path, sep, spec = line.partition(' CRC:')
        if sep and (path in (LOC, NOTES) or path.startswith('scripts/npc/')):
            crc, size = spec.split(' size:')
            entries[path] = [int(crc, 16), int(size)]
    require(LOC in entries and NOTES in entries, 'Patch resources missing')
    return dict(url=TRACKER + revision + '/game/dota/pak01_dir.txt', sha256=sha(data), entries=entries)


def patch_keys(data):
    keys = re.findall(rb'^\s*"DOTA_Patch_(\d+)_(\d+)([a-z]?)_', data, re.I | re.M)
    counts = Counter((int(a), int(b), s.decode().lower()) for a, b, s in keys)
    return {f'{a}.{b:02}{s}': counts[a, b, s] for a, b, s in sorted(counts)}


def capture():
    # PyMuPDF is needed only when extracting the original PDF. Offline review uses the saved excerpt.
    sys.path.append(str(Path('.tools/pdf-read-deps').resolve()))
    import pymupdf

    pdf = local('rulebook.pdf').read_bytes()
    with pymupdf.open(stream=pdf, filetype='pdf') as doc:
        page = doc[31].get_text().replace('\ufffd', '')
        (clause,) = [line.strip() for line in page.splitlines() if 'most up to date version' in line]
        require(
            'Before the Match' in page and 'Dota 2' in clause and 'Valve' in clause,
            'Rulebook section changed',
        )
        named = sorted(set(re.findall(r'\b7\.\d{2}[a-z]?\b', '\n'.join(p.get_text() for p in doc))))
    dates = {}
    for key, value in re.findall(
        r'^(Date|Last-Modified): ([^\r\n]+)', local('rulebook-headers.txt').read_text(), re.I | re.M
    ):
        dates[key.lower()] = parsedate_to_datetime(value).isoformat()
    rule = dict(
        url=RULEBOOK,
        sha256=sha(pdf),
        section='7.3',
        page=32,
        clause=clause,
        namedVersions=named,
        retrievedAt=dates['date'],
        httpLastModified=dates['last-modified'],
        publishedAt=None,
    )
    indices = {'6799': indexed('6799', REF_REV), '6852': indexed('6852', BUILD_REV)}
    files = {}
    for build, filename, commit in [
        (
            '6799',
            'release-localization.txt',
            json.loads(local('release-client.json').read_bytes())['items'][0],
        ),
        ('6852', 'localization.txt', json.loads(local('dotabuff.txt').read_bytes())[0]),
    ]:
        data = local(filename).read_bytes()
        require(
            commit['commit']['message'] == 'Client ' + build
            and [zlib.crc32(data), len(data)] == indices[build]['entries'][LOC],
            'Localization identity differs',
        )
        files[build] = dict(
            url=DOTABUFF + commit['sha'] + '/dota/' + LOC,
            commitAt=commit['commit']['committer']['date'],
            sha256=sha(data),
            crc32=zlib.crc32(data),
            size=len(data),
            counts=patch_keys(data),
        )
    inf = local('inf.txt').read_bytes()
    save(
        SOURCE,
        dict(
            format='h3-ewc-patch-sources-v1',
            rulebook=rule,
            indices=indices,
            localization=files,
            steamInf=dict(
                url=TRACKER + BUILD_REV + '/game/dota/steam.inf', sha256=sha(inf), text=inf.decode()
            ),
        ),
    )


def matching_notes_version(ref, actual):
    require(actual['sha256'] == ref['sha256'] and actual['counts'] == ref['counts'], 'Patch notes differ')
    require(bool(actual['counts']), 'No numbered patch notes')

    def version_order(label):
        major, minor, suffix = re.fullmatch(r'(\d+)\.(\d+)([a-z]?)', label).groups()
        return int(major), int(minor), suffix

    return max(actual['counts'], key=version_order)


def review(bundle):
    require(bundle['format'] == 'h3-ewc-patch-sources-v1', 'Unexpected source format')
    builds = read_pinned(*BUILDS)
    releases = {r['patch']: r for r in read_pinned(*RELEASES)['releases']}
    actual = bundle['localization']['6852']
    latest = matching_notes_version(bundle['localization']['6799'], actual)
    release = releases[latest]
    require(
        release['window']['serverVersion'] == '6799' and release['window']['releaseRevision'] == REF_REV,
        'Reference build lacks release provenance',
    )
    inf = dict(line.split('=', 1) for line in bundle['steamInf']['text'].splitlines())
    require(
        inf['appID'] == '570' and inf['ServerVersion'] == inf['ClientVersion'] == '6852',
        'Wrong server version',
    )
    earlier, current = [bundle['indices'][v]['entries'] for v in ('6799', '6852')]
    for version, index in [('6799', earlier), ('6852', current)]:
        loc = bundle['localization'][version]
        require(index[LOC] == [loc['crc32'], loc['size']], 'Index does not match localization')
    maps = {m['matchId']: m for m in read_pinned(*HISTORY)['maps']}
    heroes = {h['id']: h['name'] for h in read_pinned(*HEROES)['heroes']}
    rows = []
    for mid, header in builds['headers'].items():
        m = maps[mid]
        started = datetime.fromtimestamp(int(m['startedAtUs']) / 1e6, timezone.utc)
        require(
            m['isPro']
            and header['serverBuild'] == inf['ServerVersion']
            and datetime.fromisoformat(actual['commitAt']) < started
            and datetime.fromisoformat(release['announcementSensitivity']['publishedAt'])
            < started
            < datetime.fromisoformat(releases['7.41e']['announcementSensitivity']['publishedAt']),
            'Map outside audit scope',
        )
        paths = ['scripts/npc/heroes/' + heroes[p['heroId']] + '.txt' for p in m['players']]
        require(
            len(set(paths)) == 10 and set(paths) <= current.keys() and set(paths) <= earlier.keys(),
            'Incomplete hero files',
        )
        rows.append(
            dict(
                matchId=mid,
                seriesId=m['seriesId'],
                startedAt=started.isoformat(),
                serverBuild=header['serverBuild'],
                differentPickedHeroFiles=sorted(p for p in paths if earlier[p] != current[p]),
                inferredPatch=latest,
                canonicalPatch=None,
                patchKnownAt=None,
            )
        )
    npc = {p for p in earlier.keys() | current.keys() if p.startswith('scripts/npc/')}
    return dict(
        format='h3-ewc-patch-review-v1',
        scope=builds['scope'],
        buildAuditSha256=BUILDS[1],
        releasesSha256=RELEASES[1],
        historySha256=HISTORY[1],
        heroCatalogueSha256=HEROES[1],
        bundleSha256=sha(SOURCE.read_bytes()),
        announcements=[
            dict(
                patch=p,
                url=releases[p]['announcement'],
                publishedAt=releases[p]['announcementSensitivity']['publishedAt'],
            )
            for p in (latest, '7.41e')
        ],
        rulebook=bundle['rulebook'],
        latestArchivedNotes=latest,
        latestKeyCount=actual['counts'][latest],
        localizationSha256=actual['sha256'],
        archiveCommitAt=actual['commitAt'],
        npcFiles=len(npc),
        differingNpcFiles=sorted(p for p in npc if earlier.get(p) != current.get(p)),
        compiledNotesIndexMatches=current[NOTES] == earlier[NOTES],
        maps=rows,
        evidenceClass='retrospective_inference',
        explicitBuildToPatchBinding=False,
        confirmedAsOfMaps=0,
        trainingPerformed=False,
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'write', 'verify'))
    mode = parser.parse_args().mode
    if mode == 'capture':
        capture()
    else:
        expected = json.loads(REPORT.read_bytes()) if mode == 'verify' else None
        bundle = (
            read_pinned(SOURCE, expected['bundleSha256'])
            if expected is not None
            else json.loads(SOURCE.read_bytes())
        )
        report = review(bundle)
        if mode == 'write':
            save(REPORT, report)
        else:
            require(report == expected, 'Offline review differs')
        print(
            report['latestArchivedNotes'],
            report['latestKeyCount'],
            len(report['maps']),
            len(report['differingNpcFiles']),
        )
