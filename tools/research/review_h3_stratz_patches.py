"""Verify per-map provider patch labels on four already exposed development series."""
import argparse
from datetime import datetime
import hashlib
from itertools import combinations
import json
from pathlib import Path

from audit_h3_training_profiles import index
from audit_wallachia_client_stats import read_pinned, require

HISTORY = '.tools/s3-04-h3-kill-history-r2.json'
COHORT = 'docs/evidence/s3-04-h3-kill-rate-plan.json'
SOURCE = '.tools/h3-stratz-pilot-patch-receipts-r1.json'
PINS = {HISTORY: '3f7e05b7f05eae22f605971de1dfe978e7c87f414d4d71426c0e55bcffbd5e1d',
        COHORT: '282048c0e80d473b9ec62564a9cd2be0f4aadb3a231c04b64c1e60471635af3b',
        SOURCE: 'af031bdf42a3a8ed1f41d82b57e1ebbc975e07cd2604162aac0c818b352a445b'}
CATALOG_SHA = '9dfba7c206d928f2768d2b24e30d2a554cd6aebb46bedbc1347fae67c7ed5f41'
REPORT = Path('docs/evidence/s3-04-h3-stratz-pilot-patches.json')
# Target series and earlier maps from the frozen Birmingham, DreamLeague, EWC and Wallachia replay pilots.
PILOTS = [('train', '19422', '1077669', ['8739472184']),
          ('validation', '19696', '1098321', ['8813536582']),
          ('calibration', '19785', '1118356', ['8886728756', '8885871759']),
          ('development_test', '20279', '1144999', ['9009267070', '9005874165'])]


def decoded(body, sha):
    require(hashlib.sha256(body.encode()).hexdigest() == sha, 'Response digest differs')
    payload = json.loads(body)
    require(not payload.get('errors'), 'GraphQL error')
    return payload['data']


def validate_match(receipt, archived, league, versions):
    require(receipt['status'] == 200, 'Unsuccessful map response')
    m = decoded(receipt['body'], receipt['bodySha256'])['match']
    require(archived['isPro'] is True and str(m['id']) == archived['matchId'] == receipt['id']
            and str(m['seriesId']) == archived['seriesId'] and str(m['leagueId']) == league
            and m['startDateTime'] * 1_000_000 == int(archived['startedAtUs'])
            and (m['startDateTime'] + m['durationSeconds']) * 1_000_000 == int(archived['completedAtUs']),
            'Map identity, professional league or clock differs')
    picks = sorted((p['playerSlot'], p['heroId']) for p in m['players'])
    require(len(picks) == len({s for s, _ in picks}) == len({h for _, h in picks}) == 10
            and picks == sorted((p['slot'], p['heroId']) for p in archived['players'])
            and all(p['isRadiant'] is (p['playerSlot'] < 128) for p in m['players']), 'Draft differs')
    require(datetime.fromisoformat(receipt['fetchedAt']).timestamp() >= m['startDateTime'] + m['durationSeconds'],
            'Invalid receipt time')
    code = m['gameVersionId']
    require(type(code) is int and code in versions, 'Unknown provider version')
    return {'matchId': receipt['id'], 'versionId': code, 'patchName': versions[code],
            'sourceSha256': receipt['bodySha256'], 'fetchedAt': receipt['fetchedAt'], 'knownAt': None}


def eligible(target, earlier, patches):
    start = int(target['startedAtUs'])
    return (earlier['seriesId'] and earlier['seriesId'] != target['seriesId']
            and start - 90 * 86_400_000_000 <= int(earlier['startedAtUs']) < int(earlier['completedAtUs']) < start
            and patches[target['matchId']]['versionId'] == patches[earlier['matchId']]['versionId'])


def build():
    source = read_pinned(SOURCE, PINS[SOURCE])
    require(source['endpoint'] == 'https://api.stratz.com/graphql' and source['catalog']['sha256'] == CATALOG_SHA,
            'Unexpected source')
    catalog = decoded(source['catalog']['body'], CATALOG_SHA)['constants']['gameVersions']
    versions = {v['id']: v['name'] for v in catalog}
    require(len(versions) == len(catalog), 'Duplicate version code')
    receipts = {r['id']: r for r in source['receipts']}
    require(len(receipts) == len(source['receipts']), 'Duplicate map receipt')
    history = index(read_pinned(HISTORY, PINS[HISTORY])['maps'])
    cohort = read_pinned(COHORT, PINS[COHORT])
    patches, windows = {}, {}
    for window, league, series, prior in PILOTS:
        targets = [r['matchId'] for r in cohort['maps'] if json.loads(r['seriesKey']) == ['opendota', series]
                   and r['window'] == window and r['inWholeSeriesComparison']]
        require(len(targets) == 2 and set(targets) == {mid for mid, m in history.items() if m['seriesId'] == series},
                'Incomplete target series')
        for mid in targets + prior:
            patches[mid] = validate_match(receipts[mid], history[mid], league, versions)
        rows = []
        for mid in targets:
            witnesses = [p for p in prior if eligible(history[mid], history[p], patches)]
            picks = history[mid]['players']
            sides = [{p['heroId'] for p in picks if (p['slot'] < 128) == radiant} for radiant in (True, False)]
            pairs = [set(), set()]
            enemies = set()
            kills = [set(), set()]
            for w in witnesses:
                players = history[w]['players']
                known_kills = {p['heroId'] for p in players if p['kills'] is not None}
                for i, side in enumerate(sides):
                    kills[i].update(side & known_kills)
                for radiant in (True, False):
                    own = {p['heroId'] for p in players if (p['slot'] < 128) == radiant}
                    opposite = {p['heroId'] for p in players} - own
                    for i, side in enumerate(sides):
                        pairs[i].update(combinations(sorted(side & own), 2))
                    enemies.update((a, b) for a in sides[0] & own for b in sides[1] & opposite)
            rows.append(dict(matchId=mid, priorMaps=witnesses, allyPairs=list(map(len, pairs)),
                             opposingPairs=len(enemies), heroesWithKills=list(map(len, kills)),
                             providerContextCovered=bool(all(pairs) and enemies and all(kills))))
        windows[window] = {'leagueId': league, 'seriesId': series, 'targets': rows,
                           'wholeProviderSeries': int(all(r['providerContextCovered'] for r in rows))}
    require(patches.keys() == receipts.keys(), 'Unexpected extra maps')
    require(all(history[mid]['canonicalPatchId'] is None for mid in patches), 'Canonical status changed')
    return {'format': 'h3-stratz-pilot-patch-review-v1', 'scope': 'exposed_development_only',
            'inputs': PINS, 'catalogSha256': CATALOG_SHA, 'maps': patches, 'windows': windows,
            'providerLabelledMaps': len(patches), 'providerCoveredTargetMaps': sum(
                row['providerContextCovered'] for w in windows.values() for row in w['targets']),
            'wholeProviderSeries': sum(w['wholeProviderSeries'] for w in windows.values()),
            'wholeCanonicalSeries': 0, 'wholeVerifiedAsOfSeries': 0, 'trainingPerformed': False, 'deployable': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify'])
    mode = parser.parse_args().mode
    report = build()
    if mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(report, indent=2, allow_nan=False) + '\n')
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Review differs')
    print(json.dumps(report['windows']))
