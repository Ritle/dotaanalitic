"""Verify the target and decisive history replay builds for EPL series 1157594."""

import argparse
import json
from pathlib import Path
import re

from build_h3_development_tables import EVIDENCE
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_ewc_clocks import coverage
from review_h3_late_1144740 import load_maps
from review_h3_late_epl import LEAGUE, PRIOR, ROOT
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned, require, sha


SCREEN = (ROOT / EVIDENCE / 's3-04-h3-epl-late-series-review.json',
          '5476b09642f6648c2b3858a1e6b47eeb2511714b72729554866ec13db94438c7')
SERIES, FIRST, JULY, AUGUST = '1157594', '9055405538', '8912622476', '8976751962'
DISCOVERY = {
    FIRST: 'e36cdc22e2279588ba6e20168bd6d12b8bcf4ded59840d6065ac90d94927d995',
    AUGUST: 'c0bcea3c94948b82587b96d9d579dfbc59ed8e03d2e409802b3e75531318c88e',
}
HEADERS = {
    FIRST: ('57fa58ddb42226b60a5af6f232f49c826a48d2b565e6d1f01c17fa04b03bf55f', '6965'),
    JULY: ('2642a6d97d14fb8dea92b4e117ceabbf61f85fca8ce0aa11dacb17b7a29763d9', '6869'),
    AUGUST: ('388f28acc8a1cd813114cc653e11acbb605ce91a372c94201a099df42848f9d7', '6918'),
}


def new_locator(mid, frozen, directory):
    row = read_pinned(directory / f'opendota-{mid}.json', DISCOVERY[mid])
    source, raw = row['source'], row['rawBody'].encode()
    game = json.loads(raw)
    require(source['provider'] == 'opendota' and source['endpoint'] == f'/matches/{mid}'
            and source['attempts'] == 1 and sha(raw) == source['payloadSha256']
            and str(game['match_id']) == mid and str(game['series_id']) == frozen['seriesId']
            and game['leagueid'] == int(LEAGUE) and game['start_time'] * 10**6 == int(frozen['startedAtUs'])
            and (game['start_time'] + game['duration']) * 10**6 == int(frozen['completedAtUs'])
            and sorted((r['player_slot'], r['hero_id']) for r in game['players'])
            == sorted((r['slot'], r['heroId']) for r in frozen['players']),
            'New locator receipt differs from the frozen map')
    cluster, salt = game['cluster'], game['replay_salt']
    require(type(cluster) is int and cluster > 0 and type(salt) is int and salt > 0, 'Invalid native replay locator')
    allowed = [f'http://replay{cluster}.{domain}/570/{mid}_{salt}.dem.bz2'
               for domain in ('valve.net', 'dota2.com.cn')]
    require(game['replay_url'] in allowed, 'Replay locator differs')
    return raw, game['replay_url']


def header_proof(mid, frozen, provider_root, directory):
    if mid in DISCOVERY:
        raw, url = new_locator(mid, frozen, directory)
    else:
        raw, url = archived_replay_receipt(frozen, int(LEAGUE), archive_root=provider_root)
    digest, build = HEADERS[mid]
    receipt = read_pinned(directory / f'valve-{mid}.json', digest)
    proof = captured_header(mid, dict(frozen, receiptSha256=sha(raw)), receipt)
    interval = re.fullmatch(rf'bytes 0-{LIMIT - 1}/(\d+)', receipt.get('contentRange', ''))
    require(proof['url'] == url and proof['httpStatus'] == 206 and proof['serverBuild'] == build
            and receipt['etag'] and interval and int(interval[1]) >= LIMIT and len(proof['attempts']) == 1,
            'Replay header or transport differs from the pinned observation')
    return dict(serverBuild=build, sourcePayloadSha256=sha(raw), receiptSha256=digest,
                headerSha256=proof['headerSha256'], fetchedAt=proof['fetchedAt'])


def build(provider_root, receipt_root):
    screen, prior = read_pinned(*SCREEN), read_pinned(*PRIOR)
    require(screen['scope'] == 'previously_exposed_development_only' and screen['nextSeries'] == SERIES
            and not screen['admittedMaps'] and screen['coverageBefore'] == prior['revised']['common'],
            'EPL pilot scope changed')
    candidate, = [row for row in screen['series'] if row['seriesId'] == SERIES]
    targets = candidate['mapIds']
    require(targets[0] == FIRST and candidate['historyPlan']['candidateEarlyIds'] == [JULY, AUGUST],
            'EPL pilot targets or witnesses differ')
    maps = load_maps(prior)
    proofs = {mid: header_proof(mid, maps[mid], provider_root, receipt_root) for mid in HEADERS}
    target_build = proofs[FIRST]['serverBuild']
    known_builds = {mid: row['serverBuild'] for mid, row in prior['headers'].items() if row['serverBuild']}
    known_builds.update({mid: row['serverBuild'] for mid, row in proofs.items()})

    before, remaining = {}, {}
    for mid in targets:
        ids = candidate['possibleHistoryFromCompleteSeries'][mid]['historyIds']
        before[mid] = coverage([maps[donor] for donor in ids], maps[mid])
        remaining[mid] = coverage([maps[donor] for donor in ids if known_builds.get(donor, target_build) == target_build],
                                  maps[mid])
    require(all(row['covered'] for row in before.values()) and not all(row['covered'] for row in remaining.values())
            and all({JULY, AUGUST}.isdisjoint(row['historyIds']) for row in remaining.values()),
            'EPL optimistic history coverage differs after the replay checks')
    return dict(format='h3-epl-1157594-replay-review-v1', scope=screen['scope'], seriesId=SERIES,
                firstMapId=FIRST, targetMapIds=targets, cutoffAtUs=candidate['cutoffAtUs'], replayProofs=proofs,
                priorPossibleHistory=before, remainingPossibleHistory=remaining, wholeSeriesCovered=False,
                diagnosis='insufficient_same_build_history_in_frozen_pool', previousCommon=screen['coverageBefore'],
                admittedMaps=0, strictEligibleMaps=0, trainingPerformed=False, independentTestPerformed=False,
                evidenceCaptureRequests={'opendota': len(DISCOVERY), 'replay': len(HEADERS), 'stratz': 0},
                inputs={SCREEN[0].name: SCREEN[1], PRIOR[0].name: PRIOR[1],
                        **{f'opendota-{mid}.json': digest for mid, digest in DISCOVERY.items()},
                        **{f'valve-{mid}.json': data[0] for mid, data in HEADERS.items()}})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
