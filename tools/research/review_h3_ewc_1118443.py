"""Accept the EWC 1118443 calibration rows from the original PC2 receipts."""

import argparse
import base64
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, digest, exact_profiles, index, load_sources
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_calibration_recovery import BRACKETS, REPORTS, TABLE, calibration_rows
from plan_h3_series_requests import observations_through_dreamleague
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_dreamleague_two_series import record_evidence
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned, require


SERIES, LEAGUE, BUILD = '1118443', '19785', '6852'
KEY = '["opendota","1118443"]'
TARGETS = ['8887218598', '8887314193']
PILOT_SHA = '70b47cb8322f17576ab97250566589adf00d59d4726844dcb605cb1f6ade01f2'
RECEIPTS_SHA = '627fa94f7df9c581264067c11b99f5dd9e6cedca790972d412925eef86c65fe8'
CALIBRATION = (EVIDENCE / 's3-04-h3-calibration-recovery-plan.json',
               '7fb0be002092c05578eb5d91d35a3449d75dbd4d7de9fc7ac5b6297b15ef67d0')
TI = (EVIDENCE / 's3-04-h3-ti-1130710.json',
      'd82b169b2553f3999413cd0840d1139d693df783db083cf488fb74a88e8d6f9a')


def unpack(packet, expected, *, series_id=SERIES, pilot_sha=PILOT_SHA):
    require(packet['format'] == f'h3-pc2-ewc-{series_id}-receipts-v1' and packet['seriesId'] == series_id
            and packet['pilotReportSha256'] == pilot_sha and packet['encoding'] == 'base64_original_json_bytes',
            'Receipt pack identity differs')
    require(len(packet['files']) == len(expected) and {row['name'] for row in packet['files']} == expected.keys(),
            'Receipt file inventory differs')
    receipts = {}
    for row in packet['files']:
        name = row['name']
        raw = base64.b64decode(row['originalBytesBase64'], validate=True)
        require(digest(raw) == row['sha256'] == expected[name], 'Original receipt hash differs for ' + name)
        receipts[name] = json.loads(raw)
    return receipts


def replay_check(mid, match, receipt, declared, provider_root, *, build=BUILD):
    archive_payload, archive_url = archived_replay_receipt(match, int(LEAGUE), archive_root=provider_root)
    require(receipt['url'] == archive_url and receipt['discoveryReceiptSha256'] == digest(archive_payload),
            'Replay URL differs from the frozen OpenDota receipt')
    # The replay receipt binds the frozen locator. PC2's report also records its fresh OpenDota response.
    proof = captured_header(mid, match, receipt)
    response_range = re.fullmatch(rf'bytes 0-{LIMIT - 1}/(\d+)', receipt.get('contentRange', ''))
    require(response_range and int(response_range[1]) >= LIMIT and receipt.get('etag')
            and proof['httpStatus'] == declared['httpStatus'] == 206
            and proof['headerSha256'] == declared['headerSha256']
            and proof['serverBuild'] == declared['serverBuild'] == build
            and proof['fetchedAt'] == declared['observedAt']
            and len(proof['attempts']) == declared['transportAttempts'], 'Replay header differs')
    return dict(mapId=mid, serverBuild=build, headerSha256=proof['headerSha256'],
                frozenLocatorSha256=digest(archive_payload), receiptSha256=declared['replayReceiptSha256'])


def build(provider_root, pilot_file, packet_file):
    report, packet = read_pinned(pilot_file, PILOT_SHA), read_pinned(packet_file, RECEIPTS_SHA)
    sources = load_sources()
    source_sha = digest(PINS.read_bytes())
    require(report['seriesId'] == SERIES and report['leagueId'] == LEAGUE and report['plannedBuild'] == BUILD
            and report['sourcePinsSha256'] == source_sha
            and [row['mapId'] for row in report['targetMaps']] == TARGETS
            and not report['strictEligibleMaps'] and not report['independentEvaluation']
            and not sources['h2']['independentTest'] and not sources['h2']['syntheticOnly'],
            'Pilot or calibration corpus differs')
    require({path.name: sha for path, sha in REPORTS} == report['priorEvidenceSha256'],
            'PC2 and PC1 used different earlier evidence')
    maps, baseline = index(sources['history']['maps']), index(sources['h2']['rows'])
    name, sha = BRACKETS[LEAGUE]
    bracket = read_pinned(provider_root / name, sha)
    members = {mid for mid, row in maps.items() if row['seriesId'] == SERIES}
    membership = source_membership(bracket, members, SERIES, check_score=True)
    require(sha == report['valveOriginalSha256'] and membership['status'] == 'complete_map_list'
            and membership['sourceMapIds'] == TARGETS, 'Series membership differs')
    cutoff = int(report['cutoffAtUs'])
    require(int(maps[TARGETS[0]]['startedAtUs']) == cutoff, 'Series history cutoff differs')

    headers = {row['mapId']: row for row in report['headers']}
    historical = report['historicalProcessing']
    require(set(headers) == set(TARGETS) | historical.keys() and len(headers) == len(report['headers']) == 4
            and set(historical) == set(report['proposedDonors']), 'Unexpected pilot receipt scope')
    receipts = unpack(packet, {**{f'{mid}.json': row['replayReceiptSha256'] for mid, row in headers.items()},
                               **{f'stratz-{mid}.json': row['receiptSha256'] for mid, row in historical.items()}})
    builds, clocks = observations_through_dreamleague(sources, *(read_pinned(*pin) for pin in REPORTS))
    replay_proofs = {}
    for mid, row in headers.items():
        replay_proofs[mid] = replay_check(mid, maps[mid], receipts[f'{mid}.json'], row, provider_root)
        record_evidence(builds, mid, BUILD)
    clock_proofs = {}
    for mid, declared in historical.items():
        clock = clock_row(maps[mid], receipts[f'stratz-{mid}.json'], earlier=True, league=int(LEAGUE), version=188)
        require(declared['providerVersion'] == 188 and declared['timely'] and processed_before(clock, cutoff)
                and all(clock[field] == declared[field] for field in clock), 'STRATZ timing differs')
        record_evidence(clocks, mid, {field: clock[field] for field in ('parsedDateTime', 'statsDateTime')})
        clock_proofs[mid] = dict(receiptSha256=declared['receiptSha256'], **clock)
    history_ids = set(report['confirmedEarlierMaps']) | historical.keys()
    history = {}
    for target in report['targetMaps']:
        mid, measured = target['mapId'], target['verifiedTimelyHistory']
        require(set(measured['historyIds']) == history_ids
                and coverage([maps[hid] for hid in measured['historyIds']], maps[mid]) == measured,
                'Recomputed draft coverage differs')
        history[mid] = measured
    names = {row['name']: row['id'] for key, catalogue in sources.items() if key.startswith('cat-')
             for row in catalogue.values()}
    profiles = exact_profiles(sources, names)
    ready, gaps, unknown, table = calibration_rows(
        {KEY: dict(maps=TARGETS)}, history, baseline, maps, builds, clocks, profiles, sources, [])
    require(ready == {KEY: TARGETS} and not gaps and not unknown
            and [row['matchId'] for row in table['rows']] == TARGETS, 'Common pilot inputs differ')

    frozen, ewc, ti = (read_pinned(*pin) for pin in (TABLE, CALIBRATION, TI))
    prior_rows = [row for row in frozen['rows'] if row['window'] == 'calibration']
    prior_rows.extend(ewc['addedCalibrationRows'])
    prior_rows.extend(ti['addedCalibrationRows'])
    old = index(prior_rows)
    before = dict(maps=len(old), wholeSeries=len({row['seriesKey'] for row in old.values()}))
    require(before == ti['verifiedCommon'] == {'maps': 12, 'wholeSeries': 6}
            and set(TARGETS).isdisjoint(old) and all(row['window'] == 'calibration' for row in prior_rows)
            and all(row['matchId'] not in TARGETS for row in frozen['rows'])
            and table['orders'] == frozen['featureOrder'] == ewc['featureOrder'] == ti['featureOrder'],
            'Calibration baseline or feature order differs')
    rows = sorted([*prior_rows, *table['rows']], key=lambda row: (row['startedAt'], row['matchId']))
    after = dict(maps=len(rows), wholeSeries=len({row['seriesKey'] for row in rows}))
    require(after == {'maps': 14, 'wholeSeries': 7}, 'Restored calibration totals differ')
    return dict(format='h3-ewc-1118443-calibration-extension-v1', scope='previously_exposed_development_only',
                seriesKey=KEY, cutoffAtUs=str(cutoff), targetMembership=membership, serverBuild=BUILD,
                replayProofs=replay_proofs, historicalClocks=clock_proofs,
                previousCommon=before, verifiedCommon=after, minimumMaps=ewc['minimumMaps'],
                remainingMaps=ewc['minimumMaps'] - after['maps'], addedCalibrationMapIds=TARGETS,
                featureOrder=table['orders'], rows=rows, strictEligibleMaps=0, providerRequests=0,
                trainingPerformed=False, independentEvaluation=False, deployable=False,
                inputs={**{path.name: value for path, value in (TABLE, CALIBRATION, TI, *REPORTS)},
                        pilot_file.name: PILOT_SHA, packet_file.name: RECEIPTS_SHA, name: sha,
                        PINS.name: source_sha, BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ('provider_root', 'pilot_file', 'packet_file'):
        parser.add_argument(argument, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.pilot_file, args.packet_file), indent=2, allow_nan=False))
