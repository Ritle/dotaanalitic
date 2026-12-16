"""Verify the archived TI calibration replay checks and bound earlier draft coverage."""

import argparse
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, index, inspect_history
from build_h3_development_tables import EVIDENCE, micros
from plan_h3_calibration_recovery import BRACKETS
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6791 import historical_pool
from review_h3_ewc_clocks import coverage
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned, require


QUEUE = (EVIDENCE / 's3-04-h3-calibration-recovery-plan.json',
         '7fb0be002092c05578eb5d91d35a3449d75dbd4d7de9fc7ac5b6297b15ef67d0')
LEAGUE = '19719'
ALTERNATIVES = {
    '1130950': ['8946860406', '8948094346'],
    '1132977': ['8958607830', '8958842370', '8959067169'],
}
ARCHIVES = {
    'tracker-commits.json': '5146ddb807a79de95840ca6b469c03402ca979c176f1d39b42dd60c774199a60',
    'dotabuff-commits.json': 'ac11e1b9b8bbc281bd076dca4da76b6a48b7f72951932d73a892bca8c3760236',
}


def matching_history(ids, headers, target_build):
    require(target_build is not None, 'Target build is unresolved')
    return [mid for mid in ids if headers[mid]['serverBuild'] == target_build]


def revision_hint(cache, build):
    archives = {name: read_pinned(cache / name, digest) for name, digest in ARCHIVES.items()}
    tracker, = [r for r in archives['tracker-commits.json'] if r['commit']['message'].startswith(f'{build} |')]
    dotabuff, = [r for r in archives['dotabuff-commits.json'] if r['commit']['message'] == f'Client {build}']
    refs = {name: dict(revision=row['sha'], recordedAt=row['commit']['committer']['date'])
            for name, row in (('steamTracking', tracker), ('dotabuff', dotabuff))}
    return dict(**refs, earliestArchiveAt=min(ref['recordedAt'] for ref in refs.values()))


def replay_checks(ids, cache, direct_cache, maps, provider_root, *, league=LEAGUE):
    results = {}
    for mid in sorted(ids):
        match = maps[mid]
        url = archived_replay_url(match, int(league), archive_root=provider_root)
        raw = (cache / (mid + '.json')).read_bytes()
        receipt = json.loads(raw)
        header = captured_header(mid, match, receipt)
        response_range = re.fullmatch(rf'bytes 0-{LIMIT - 1}/(\d+)', receipt.get('contentRange', ''))
        require(header['url'] == url and header['httpStatus'] == 206 and header['serverBuild'] is not None
                and receipt.get('etag') and response_range and int(response_range[1]) >= LIMIT,
                'Replay was not verified')
        direct = direct_cache / (mid + '.json')
        direct_evidence = None
        if direct.exists():
            direct_raw = direct.read_bytes()
            prior = captured_header(mid, match, json.loads(direct_raw))
            require(prior['url'] == url and prior['httpStatus'] is None, 'Direct result changed')
            direct_evidence = dict(sha256=sha256(direct_raw).hexdigest(), attempts=prior['attempts'])
        results[mid] = dict(seriesId=match['seriesId'], locatorSha256=match['receiptSha256'],
                            receiptSha256=sha256(raw).hexdigest(), compressedPrefixSha256=receipt['sha256'],
                            directEvidence=direct_evidence, **header)
    return results


def archive_window(first, targets, event_ids, members, bracket, maps, builds, hint):
    build = builds[first['matchId']]
    _, possible = inspect_history(first, historical_pool(maps, builds, build=build), {})
    after_hint = [row for row in possible if row['matchId'] in event_ids
                  and int(row['startedAtUs']) >= micros(hint)]
    verified = [row for row in after_hint if source_membership(
        bracket, members[row['seriesId']], row['seriesId'], check_score=True)['status'] == 'complete_map_list']
    return dict(candidateIds=[row['matchId'] for row in verified],
                potentialCoverage={t['matchId']: coverage(verified, t) for t in targets})


def build(archive_root, provider_root, cache, direct_cache):
    plan = read_pinned(*QUEUE)
    require(plan['scope'] == 'previously_exposed_development_only', 'Calibration scope changed')
    paths = json.loads(PINS.read_bytes())
    sources = {key: read_pinned(archive_root / paths[key]['path'], paths[key]['sha256']) for key in ('history', 'h2')}
    maps, baseline = index(sources['history']['maps']), index(sources['h2']['rows'])
    name, bracket_digest = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / name, bracket_digest)
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league bracket')
    members = defaultdict(set)
    for row in maps.values():
        members[row['seriesId']].add(row['matchId'])
    event_ids = {str(mid) for row in bracket['series_infos'] for mid in row['match_ids']}
    original = {mid for group in plan['oneHistoryMapPilots'] for mid in group['headerIds']}
    checked = original | {mid for ids in ALTERNATIVES.values() for mid in ids}
    require(checked <= event_ids and len(checked) == 11, 'Review scope changed')
    headers = replay_checks(checked, cache, direct_cache, maps, provider_root)
    require({mid for mid, row in headers.items() if row['directEvidence'] is not None} == original,
            'Direct evidence differs from the original pilot')
    builds = {mid: row['serverBuild'] for mid, row in headers.items()}
    results = []
    for group in plan['oneHistoryMapPilots']:
        key = group['seriesKey']
        series_id = json.loads(key)[1]
        targets = [maps[mid] for mid in group['targetMapIds']]
        first = targets[0]
        require(group['leagueId'] == LEAGUE and int(first['startedAtUs']) == micros(group['cutoffAt'])
                and all(baseline[t['matchId']]['seriesKey'] == key
                        and baseline[t['matchId']]['nominalWindow'] == 'calibration'
                        and baseline[t['matchId']]['pairedEligible'] for t in targets), 'Target cohort changed')
        target_build, = {builds[t['matchId']] for t in targets}
        membership = source_membership(bracket, members[series_id], series_id, check_score=True)
        require(membership['status'] == 'complete_map_list' and membership['sourceMapIds'] == group['targetMapIds'],
                'Target membership differs from the bracket')
        require(all(headers[mid]['locatorSha256'] == sha for mid, sha in group['archivedLocatorSha256'].items()),
                'Replay locator differs from the queue')
        alternatives = ALTERNATIVES[series_id]
        history_ids = [group['historyMapId'], *alternatives]
        require(builds[group['historyMapId']] != target_build, 'Original history needs a new review')
        require(all(int(maps[mid]['completedAtUs']) < int(first['startedAtUs'])
                    and maps[mid]['seriesId'] != series_id for mid in history_ids), 'History crosses the cutoff')
        matching = matching_history(history_ids, headers, target_build)
        matching_coverage = {t['matchId']: coverage([maps[mid] for mid in matching], t) for t in targets}
        require(not all(item['covered'] for item in matching_coverage.values()), 'Clock and client review now needed')
        hint = revision_hint(cache, target_build)
        results.append(dict(seriesKey=key, targetMapIds=group['targetMapIds'], cutoffAt=group['cutoffAt'],
                            targetBuild=target_build, rejectedOriginalMapId=group['historyMapId'],
                            alternatives=alternatives, sameBuildHistory=matching_coverage,
                            clientArchiveHint=hint, afterArchiveHint=archive_window(
                                first, targets, event_ids, members, bracket, maps, builds, hint['earliestArchiveAt'])))
    return dict(format='h3-ti-calibration-replay-review-v1', scope=plan['scope'],
                inputs={QUEUE[0].name: QUEUE[1], name: bracket_digest,
                        **{key: paths[key]['sha256'] for key in sources}, **ARCHIVES},
                headers=headers, series=results, verifiedCommon=plan['verifiedCommon'], calibrationMapsAdded=0,
                stratzRequests=0, strictEligibleMaps=0, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'cache', 'direct_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.cache, args.direct_cache),
                     indent=2, allow_nan=False))
