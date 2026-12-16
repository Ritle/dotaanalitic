"""Accept EWC 1121275 calibration rows after replaying the PC2 handoff."""

import argparse
import base64
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, exact_profiles, index, load_sources
from build_h3_development_tables import BRIDGE, EVIDENCE, micros
from plan_h3_calibration_recovery import BRACKETS, TABLE, calibration_rows
from review_h3_dreamleague_6791 import verify_client
from review_h3_ewc_1118443 import LEAGUE, replay_check, unpack
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require


SERIES, BUILD = '1121275', '6860'
KEY = '["opendota","1121275"]'
TARGETS = ['8900771154', '8900882416']
DONORS = ['8896731473', '8897585705', '8899120700']
PILOT = ('h3-pc2-ewc-1121275-pilot-r1.json', 'efa810dfc9fcdc24aca434fd1397c9d94590f268915a7c24c7e4e45abc33d2d1')
PACKET = ('h3-pc2-ewc-1121275-receipts-r1.json', 'bc0b30a3bf2bca167efc20753b442767e1bbd90cbba8de0a482051e297f5ed7e')
CLIENT = ('h3-pc2-ewc-6860-profile-and-pilot-r1.json', '7dd45ec81b81839f3a72e4bb4b85e98791009d18e2a28d6416a6bc41b0f5c8ae')
TRACKER = ('tracker-commit.json', 'c7dea3c5f69b1d1a8a9e53c2ad2fe738fc50b415cce553b84f4646eafd70d654')
PRIOR = (EVIDENCE / 's3-04-h3-ewc-1118443-calibration-extension.json',
         '9c96d96fe399633cb4efb37ce9a208800b4ff6f1b7e38d50fc6627740ca90a66')


def client_profile(sources, receipt_root, report, client, cutoff):
    expected, pins = client['clientProfile'], client['inputs']['clientFiles']
    require(expected['sameHeroResourceAs6852'] is True
            and {key: value for key, value in expected.items() if key != 'sameHeroResourceAs6852'}
            == report['clientProfile'], 'PC2 client proof differs')
    tracker = read_pinned(receipt_root / TRACKER[0], TRACKER[1])
    require(tracker['sha'] == expected['steamTrackingRevision'] and tracker['commit']['message'].startswith(f'{BUILD} |')
            and tracker['commit']['committer']['date'] == expected['steamTrackingCommitAt']
            and micros(expected['steamTrackingCommitAt']) < cutoff, 'Archived SteamTracking revision differs')
    names = ('steam.inf', 'pak01_dir.txt')
    version, archive_index = ((receipt_root / name).read_bytes() for name in names)
    require(digest(version) == pins[names[0]] and digest(archive_index) == pins[names[1]], 'Client receipt hash differs')
    heroes = base64.b64decode(sources['ewcSource']['files']['6852']['scripts/npc/npc_heroes.txt'], validate=True)
    require(verify_client(version, archive_index, heroes, build=BUILD) == expected['resource']
            and digest(heroes) == pins['npc_heroes.txt'], 'Build 6860 hero resource differs from the frozen source')
    hero_names = {row['name']: row['id'] for key, catalogue in sources.items() if key.startswith('cat-')
                  for row in catalogue.values()}
    return {BUILD: exact_profiles(sources, hero_names)['6852']}


def build(provider_root, receipt_root):
    report, packet, client = (read_pinned(receipt_root / name, sha) for name, sha in (PILOT, PACKET, CLIENT))
    prior, frozen = read_pinned(*PRIOR), read_pinned(*TABLE)
    sources = load_sources()
    source_sha = digest(PINS.read_bytes())
    require(report['seriesId'] == SERIES and report['leagueId'] == LEAGUE and report['plannedBuild'] == BUILD
            and report['sourcePinsSha256'] == prior['inputs'][PINS.name] == source_sha
            and report['planSha256'] == CLIENT[1] and report['targetIds'] == TARGETS
            and report['plannedAdditionalHistoryIds'] == DONORS and report['reusedTimelyHistoryIds'] == []
            and not report['independentEvaluation'] and not report['trainingPerformed']
            and not sources['h2']['independentTest'] and not sources['h2']['syntheticOnly'],
            'Pilot or calibration cohort differs')
    maps, baseline = index(sources['history']['maps']), index(sources['h2']['rows'])
    name, sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / name, sha)
    members = {mid for mid, row in maps.items() if row['seriesId'] == SERIES}
    membership = source_membership(bracket, members, SERIES, check_score=True)
    require(sha == report['valveOriginalSha256'] and membership['status'] == 'complete_map_list'
            and membership['sourceMapIds'] == TARGETS, 'EWC series membership differs')
    cutoff = int(report['firstMapAtUs'])
    require(int(maps[TARGETS[0]]['startedAtUs']) == cutoff, 'Series history cutoff differs')
    profiles = client_profile(sources, receipt_root, report, client, cutoff)

    headers = {row['mapId']: row for row in report['headers']}
    historical = report['historicalProcessing']
    require(set(headers) == set(TARGETS + DONORS) and len(report['headers']) == 5
            and set(historical) == set(DONORS), 'Unexpected pilot receipt scope')
    receipts = unpack(packet, {**{f'{mid}.json': row['replayReceiptSha256'] for mid, row in headers.items()},
                               **{f'stratz-{mid}.json': row['receiptSha256'] for mid, row in historical.items()}},
                      series_id=SERIES, pilot_sha=PILOT[1])
    proofs = {mid: replay_check(mid, maps[mid], receipts[f'{mid}.json'], row, provider_root, build=BUILD)
              for mid, row in headers.items()}
    clocks, clock_proofs = {}, {}
    for mid, declared in historical.items():
        clock = clock_row(maps[mid], receipts[f'stratz-{mid}.json'], earlier=True, league=int(LEAGUE), version=188)
        require(declared['providerGameVersionId'] == 188 and declared['timely'] and processed_before(clock, cutoff)
                and all(clock[field] == declared[field] for field in clock), 'STRATZ timing differs')
        clocks[mid] = {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')}
        clock_proofs[mid] = dict(receiptSha256=declared['receiptSha256'], **clock)
    history = [maps[mid] for mid in DONORS]
    require(all(coverage(history, maps[mid]) == report['verifiedHistoricalCoverage'][mid] for mid in TARGETS),
            'Recomputed draft coverage differs')
    ready, gaps, unknown, table = calibration_rows(
        {KEY: dict(maps=TARGETS)}, {}, baseline, maps, dict.fromkeys(proofs, BUILD), clocks, profiles, sources, history)
    require(ready == {KEY: TARGETS} and not gaps and not unknown
            and [row['matchId'] for row in table['rows']] == TARGETS, 'Common pilot inputs differ')

    old = index(prior['rows'])
    before = dict(maps=len(old), wholeSeries=len({row['seriesKey'] for row in old.values()}))
    require(before == prior['verifiedCommon'] == {'maps': 14, 'wholeSeries': 7}
            and len(old) == len(prior['rows']) and not prior['strictEligibleMaps']
            and set(TARGETS).isdisjoint(old) and all(row['window'] == 'calibration' for row in old.values())
            and all(row['matchId'] not in TARGETS for row in frozen['rows'])
            and table['orders'] == frozen['featureOrder'] == prior['featureOrder'], 'Calibration baseline differs')
    rows = sorted([*prior['rows'], *table['rows']], key=lambda row: (row['startedAt'], row['matchId']))
    after = dict(maps=len(rows), wholeSeries=len({row['seriesKey'] for row in rows}))
    require(after == {'maps': 16, 'wholeSeries': 8}, 'Restored calibration totals differ')
    return dict(format='h3-ewc-1121275-calibration-extension-v1', scope='previously_exposed_development_only',
                seriesKey=KEY, cutoffAtUs=str(cutoff), targetMembership=membership, serverBuild=BUILD,
                clientProfile=client['clientProfile'], replayProofs=proofs, historicalClocks=clock_proofs,
                previousCommon=before, verifiedCommon=after, minimumMaps=prior['minimumMaps'],
                remainingMaps=prior['minimumMaps'] - after['maps'], addedCalibrationMapIds=TARGETS,
                featureOrder=table['orders'], rows=rows, strictEligibleMaps=0, providerRequests=0,
                trainingPerformed=False, independentEvaluation=False, deployable=False,
                inputs={TABLE[0].name: TABLE[1], PRIOR[0].name: PRIOR[1], PINS.name: source_sha, name: sha,
                        **dict((PILOT, PACKET, CLIENT, TRACKER)),
                        **{file: client['inputs']['clientFiles'][file] for file in ('steam.inf', 'pak01_dir.txt')},
                        BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
