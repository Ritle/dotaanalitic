"""Recheck the 1win 1127423 reserve from pinned drafts, replay headers and processing metadata."""
import argparse
from collections import Counter
import json
from pathlib import Path
import re

import review_h3_1win_1127656 as prior
from audit_h3_expansion import digest, load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_calibration import BRACKET, EXPLORER, LEAGUE, PROTECTION, check_protected_groups
from review_h3_birmingham_build import pair_coverage
from review_h3_ewc_clocks import body, processed_before
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned

WORK = Path('.tools/h3-1win-1127423-pc1')
SID, IDS, BUILD = '1127423', ['8929260132', '8929364604'], '6884'
CUTOFF_US = 1785858024 * 10**6
SELECTED = '2026-12-17T17:14:00Z'
PC2_CLOCK = '8925909470'
FILES = {
    'alternatives.json': 'c6a538f16b8efbefcd60502eeabf113778ac52b86fca9833ffd49baeaefac200',
    'clocks.json': '52e5f5d63e369374c2a003654c05e8864223223dfa866e9110f70f5df5ab833d',
    'discovery.json': 'c1e7b7ebc14342f977792a80bb65caa602759ebe2bc5f9d7e00364953868e7d6',
    'guard.json': '6b830356165262221ee64dee461b3c5a99c09588fb55116404bb6946f1e4bb19',
    'locations.json': 'dc52050bed825e5089f23a4c6655a1a429a8d8c584bf64070b5e85db8ed42e62',
    'od-8929364604.json': 'bf7d26efaa1c6077a8acbcd0acb1fb09b671568ad104919a8a2b37f5b2dc3990',
    'valve-8928851109.json': '94241777d18f8af5b899ab2e29b23a812e3a376389884a14e8e883c5d4663c19',
    'valve-8929124210.json': '534da66dba4b8ab4cd6a03bda66ae3a5b09b7994ac18bd3da800fcad9e43faac',
    'valve-8929156216.json': '05fd5e1166e4fa7cb838833d08e861feaf59f7a7af6a756b91a98e7eb570b310',
    'valve-8929364604.json': 'a151fba1e8aafeab1fcfa9b3b0ba776ac367ab2a387e28216e014b9f8eb5703c',
}
REPORT_SHA = '3cc294f6a8388a0eaa9fece4070f942a6cfcc66b04d0c093c6b1f12f8f71b798'


def receipt(name):
    if name in (f'od-{IDS[0]}.json', f'valve-{IDS[0]}.json'):
        return prior.receipt(name)
    return read_pinned(WORK / name, FILES[name])


def history_and_witnesses(pool):
    # Both maps use the first map start. A previous game in this BO3 cannot supply a pair.
    earlier = {k: m for k, m in pool.items() if m['seriesId'] != SID and int(m['completedAtUs']) < CUTOFF_US}
    require(all(m['isPro'] is True and m['matchId'] == k and 0 < int(m['startedAtUs']) < int(m['completedAtUs'])
                for k, m in earlier.items()), 'Invalid earlier map')
    matches = {t: sorted(k for k, m in earlier.items() if pair_coverage([m], pool[t])['radiantAlly']) for t in IDS}
    require(all(matches.values()), 'Incomplete Radiant pair search')
    return earlier, matches


def metadata(r, mids, pool, *, discovery=False, selected=SELECTED):
    data = body(r)
    fields = 'id seriesId leagueId startDateTime ' + (
        'clusterId replaySalt' if discovery else 'parsedDateTime statsDateTime gameVersionId')
    query = 'query H3Replay' if discovery else 'query H3Processing'
    query += ' { ' + ' '.join(f'm{k}:match(id:{k}) {{ {fields} }}' for k in mids) + ' }'
    require(r['url'] == 'https://api.stratz.com/graphql' and r['query'] == query and not data.get('errors')
            and micros(r['fetchedAt']) <= micros(selected) and len(mids) == len(set(mids))
            and set(data['data']) == {'m' + k for k in mids}, 'Invalid metadata batch')
    rows = {}
    for mid in mids:
        row, m = data['data']['m' + mid], pool[mid]
        require(isinstance(row, dict) and set(row) == set(fields.split()) and str(row['id']) == mid
                and str(row['seriesId']) == m['seriesId'] and str(row['leagueId']) == m['leagueId']
                and row['startDateTime'] * 10**6 == int(m['startedAtUs']), 'Unbound processing metadata')
        if discovery:
            require(type(row['clusterId']) is int and row['clusterId'] > 0 and row['replaySalt'] is None,
                    'Unexpected discovery metadata')
            rows[mid] = row['clusterId']
        else:
            require(row['gameVersionId'] == 189, 'Different STRATZ version')
            rows[mid] = {k: row[k] for k in ('parsedDateTime', 'statsDateTime')}
    return rows


def check_times(m, clock, observed):
    end = int(m['completedAtUs'])
    require(end < CUTOFF_US and m['seriesId'] != SID and set(clock) == {'parsedDateTime', 'statsDateTime'}
            and all(type(t) is int and end <= t * 10**6 <= micros(observed) for t in clock.values()),
            'Unknown or impossible processing time')
    require(not processed_before(clock, CUTOFF_US), 'Timely witness needs a full review')
    return dict(leagueId=m['leagueId'], seriesId=m['seriesId'], completedAtUs=m['completedAtUs'],
                **clock, reason='no_verified_processing_before_series')


def donor_builds(mids, pool):
    clusters = metadata(receipt('discovery.json'), mids, pool, discovery=True)
    loc = receipt('locations.json')
    expected = ('SELECT match_id::text,series_id::text,leagueid::text,start_time,cluster,replay_salt FROM matches '
                f"WHERE match_id IN ({','.join(mids)}) AND lobby_type=1 AND game_mode=2 ORDER BY match_id")
    page = json.loads(loc['body'])
    require(loc['query'] == expected and digest(loc['body'].encode()) == loc['sha256']
            and [r['match_id'] for r in page['rows']] == mids and page['rowCount'] == len(mids),
            'Changed replay locator batch')
    builds = {}
    for row in page['rows']:
        mid = row['match_id']
        m = pool[mid]
        require(row['series_id'] == m['seriesId'] and row['leagueid'] == m['leagueId']
                and row['start_time'] * 10**6 == int(m['startedAtUs']) and row['cluster'] == clusters[mid]
                and str(row['replay_salt']).isdecimal(), 'Unbound locator')
        url = f"http://replay{clusters[mid]}.valve.net/570/{mid}_{row['replay_salt']}.dem.bz2"
        replay = receipt(f'valve-{mid}.json')
        proof = captured_header(mid, dict(receiptSha256=loc['sha256']), replay)
        span = re.fullmatch(rf'bytes 0-{LIMIT-1}/(\d+)', replay['contentRange'])
        require(span and int(span[1]) >= LIMIT and proof['httpStatus'] == 206 and proof['url'] == url
                and micros(loc['fetchedAt']) <= micros(proof['fetchedAt']) <= micros(SELECTED)
                and proof['serverBuild'] == BUILD, 'Unverified donor replay or build')
        builds[mid] = proof['serverBuild']
    return builds


def check_scope(provider, parent, pool, witnesses):
    guard = receipt('guard.json')
    known = guard['inventory']
    require(known == read_pinned(*prior.GUARD)['inventory'] and set(IDS) <= set(known['mapIds'])
            and SID in known['openDotaSeriesIds'] and guard['maps'] == sorted(pool)
            and guard['series'] == sorted({m['seriesId'] for m in pool.values()})
            and digest(''.join(guard['revisions']).encode()) == parent['guard']['revisionListSha256']
            and guard['tables'] == dict(claims=None, receipts=None) and guard['claims'] is None
            and micros(guard['observedAt']) <= micros(SELECTED), 'Different exposure inventory')
    series = {SID} | {pool[k]['seriesId'] for k in witnesses}
    groups = {sid: [k for k, m in pool.items() if m['seriesId'] == sid] for sid in series}
    require({pool[k]['leagueId'] for k in witnesses} <= {LEAGUE, '19917'}, 'Unreviewed league')
    check_protected_groups(provider, parent, load_sources(), groups)
    return dict(observedAt=guard['observedAt'], revisions=len(guard['revisions']), localOverlap=False,
                liveIndependentClaimsVerified=False, scope='metadata_only_no_new_exposure',
                witnessMapsAbsent=sorted(witnesses - set(known['mapIds'])),
                witnessSeriesAbsent=sorted(series - set(known['openDotaSeriesIds'])))


def targets(provider, bracket, pool):
    info, = [s for s in bracket['series_infos'] if str(s['series_id']) == SID]
    require(str(bracket['info']['league_id']) == LEAGUE and info['start_time'] * 10**6 == CUTOFF_US
            and int(pool[IDS[0]]['completedAtUs']) < int(pool[IDS[1]]['startedAtUs']), 'Wrong event or order')
    archive = read_pinned(provider / 'bo3-fresh-final/readback-s3-09-bo3-fresh-history-sources.json', EXPLORER)
    page, = [v for v in archive['explorer'].values() if all(t in v['body'] for t in IDS)]
    rows = [v for v in json.loads(page['body'])['rows'] if v['id'] in IDS]
    require(digest(page['body'].encode()) == page['sha256'] and 'm.lobby_type=1' in page['query']
            and sorted(v['id'] for v in rows) == IDS, 'Invalid target archive')
    for row in rows:
        mid = row['id']
        m, build, _ = prior.observed(mid, row, pool, targets=IDS, series=SID, selected=SELECTED, read=receipt)
        require(m == pool[mid] and build == BUILD
                and {int(row['radiant']), int(row['dire'])} == {info['team_id_1'], info['team_id_2']},
                'Target teams, draft or build differ')
    return page['sha256']


def build(provider=Path('../dotaanalitic/.tools')):
    parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', prior.PARENT)
    report = read_pinned(EVIDENCE / 's3-04-h3-1win-1127656-readiness.json', prior.REPORT_SHA)
    bracket = read_pinned(Path('.tools/h3-1win-20009') / BRACKET[0], BRACKET[1])
    page = prior.receipt('prior-96h.json')
    pool = prior.checked_page(page)
    reserve = prior.inspect_reserve(pool, bracket)
    require(reserve == report['reserve'] and reserve['seriesId'] == SID and reserve['mapIds'] == IDS
            and int(reserve['cutoffAtUs']) == CUTOFF_US and report['inputs']['parent'] == prior.PARENT,
            'Different 24-hour plan or series')
    earlier, pairs = history_and_witnesses(pool)
    mandatory = reserve['neededForPairs']
    witnesses = set(mandatory).union(*pairs.values())
    require(len(pool) == 72 and len(earlier) == 62 and witnesses <= set(earlier)
            and PC2_CLOCK in witnesses - set(mandatory), 'Different search range')
    guard = check_scope(provider, parent, pool, witnesses)
    archived_page = targets(provider, bracket, pool)
    builds = donor_builds(mandatory, earlier)
    checks = {}
    alternatives = sorted(witnesses - set(mandatory) - {PC2_CLOCK})
    for name, mids in [('clocks.json', mandatory), ('alternatives.json', alternatives)]:
        r = receipt(name)
        for mid, clock in metadata(r, mids, earlier).items():
            checks[mid] = check_times(earlier[mid], clock, r['fetchedAt'])
    pc2 = read_pinned(*prior.PLAN)['inputs']['h3-pc2-tier1-1win-playoffs-r1.json']
    pilot = read_pinned(Path('.tools/pc2-check-1217-1632') / (pc2 + '.json'), pc2)
    row = pilot['priorClockEvidence'][PC2_CLOCK]
    require(str(pilot['officialLeagueId']) == earlier[PC2_CLOCK]['leagueId'] == LEAGUE
            and re.fullmatch('[a-f0-9]{64}', row['receiptSha256']), 'Wrong PC2 clock source')
    clock = dict(parsedDateTime=micros(row['parsedUtc']) // 10**6, statsDateTime=micros(row['statsUtc']) // 10**6)
    checks[PC2_CLOCK] = check_times(earlier[PC2_CLOCK], clock, SELECTED)
    require(checks.keys() == witnesses, 'Missing alternative')
    return dict(format='h3-1win-1127423-readiness-v1', scope=parent['scope'], seriesId=SID, mapIds=IDS,
                cutoffAtUs=str(CUTOFF_US), selectedAt=SELECTED, targetBuild=BUILD, guard=guard,
                prior24h=reserve['singleSources'], requiredDonorBuilds=builds,
                explorer=dict(fromInclusiveUs=str((prior.CUTOFF - 96 * 3600) * 10**6), fetchedAt=page['fetchedAt'],
                              rows=len(pool), earlierMaps=len(earlier), leagues=Counter(m['leagueId'] for m in earlier.values())),
                radiantAllyWitnesses=pairs, processing=checks,
                inputs=dict(parent=prior.PARENT, reserve=prior.REPORT_SHA, bracket=BRACKET[1], explorer=EXPLORER,
                            archivedPage=archived_page, pc2=pc2, protection=PROTECTION, receipts=FILES),
                verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0, remainingMaps=parent['remainingMaps'],
                status='deferred_missing_timely_ally_history', trainingPerformed=False, independentEvaluation=False,
                independentDisposition='excluded_as_previously_exposed', scoringPerformed=False,
                targetOutcomesIncluded=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(status=result['status'], sha256=REPORT_SHA)))
