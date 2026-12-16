"""Review the Wallachia 9 pilot after validating the recorded replay and STRATZ receipts."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_late_recovery import LATE, plan
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_late_1144740 import BUILD, LEAGUE, load_maps, verify_headers
from review_h3_late_pilot_builds import read_pinned, require


PRIOR = (EVIDENCE / 's3-04-h3-wallachia-1145115-late-extension.json',
         '22d5a4c2dd17bc6d1f5ac79f0efa02ae2e1b3f131d1573a2982feb303b1a5124')
SERIES = '["opendota","1145441"]'
DONOR = '9009747865'
CLOCK = '3e576c13f8be9259d9dbe5e01533aea7a825fb30009ea4c6c74ca24076b9eeb6'
REPLACEMENT = '9009924057'
REPLACEMENT_CLOCK = '9d3b5ba781283b6ce908a52e04948709baa9a3aed15adf4a8a30d67d464f8838'
RESERVE = '9007618656'
RESERVE_HEADER = 'b6db124cb0b26d418773c1a81aad0fb3e7d642d2c024a8c319303481749dae94'
RESERVE_CLOCK = '2573cfdd7a899ca512415c664e6b8f23475ec49727ecb674cad402aa28bbb410'
HEADERS = {
    '9011102813': 'c3aad3444826dfffb2e31ef7204588dde23a21b19c5910a81764a08df0441ed6',
    '9011229961': '92c54dd77669bae25c3e9e4ae0e54a293b9821f7a157ae49278e5bf832fde6c6',
}


def build(provider_root, receipt_root):
    prior = read_pinned(*PRIOR)
    queue = prior['revised']
    candidate = queue['queue'][0]
    require(prior['strictEligibleMaps'] == 0 and queue['nextSeries'] == candidate['seriesKey'] == SERIES
            and candidate['providerLeagueId'] == LEAGUE and candidate['buildHypothesis'] == BUILD
            and set(candidate['headerIds']) == HEADERS.keys() and candidate['possibleClockIds'] == [DONOR],
            'Pinned Wallachia pilot differs')
    maps = load_maps(prior)
    headers = verify_headers(maps, candidate, provider_root, receipt_root, HEADERS)
    donor_header = prior['headers'][DONOR]
    require(donor_header['serverBuild'] == BUILD and donor_header['httpStatus'] == 206,
            'Historical replay build differs')
    cutoff = int(candidate['cutoffAtUs'])
    require(int(maps[DONOR]['completedAtUs']) < cutoff
            and all(maps[mid]['seriesId'] == '1145441' for mid in headers)
            and min(int(maps[mid]['startedAtUs']) for mid in headers) == cutoff,
            'Series cutoff differs')
    clock = clock_row(maps[DONOR], read_pinned(receipt_root / f'stratz-{DONOR}.json', CLOCK),
                      earlier=True, league=int(LEAGUE), version=190)
    require(clock['parsedDateTime'] * 10**6 < cutoff <= clock['statsDateTime'] * 10**6
            and not processed_before(clock, cutoff), 'History availability differs')
    replacement_header = read_pinned(*LATE)['headers'][REPLACEMENT]
    require(replacement_header['serverBuild'] == BUILD and replacement_header['httpStatus'] == 206,
            'Replacement replay build differs')
    replacement = clock_row(maps[REPLACEMENT], read_pinned(receipt_root / f'stratz-{REPLACEMENT}.json', REPLACEMENT_CLOCK),
                            earlier=True, league=int(LEAGUE), version=190)
    require(int(maps[REPLACEMENT]['completedAtUs']) < cutoff <= replacement['parsedDateTime'] * 10**6
            and not processed_before(replacement, cutoff), 'Replacement history availability differs')
    reserve_scope = dict(candidate, archivedLocatorSha256={RESERVE: maps[RESERVE]['receiptSha256']})
    reserve_headers = verify_headers(maps, reserve_scope, provider_root, receipt_root, {RESERVE: RESERVE_HEADER})
    reserve = clock_row(maps[RESERVE], read_pinned(receipt_root / f'stratz-{RESERVE}.json', RESERVE_CLOCK),
                        earlier=True, league=int(LEAGUE), version=190)
    require(int(maps[RESERVE]['completedAtUs']) < cutoff <= reserve['parsedDateTime'] * 10**6
            and not processed_before(reserve, cutoff), 'Reserve history availability differs')
    observations = dict(headers={**prior['headers'], **headers, **reserve_headers},
                        historicalClocks={**prior['historicalClocks'],
                                          DONOR: dict(receiptSha256=CLOCK, eligibleBeforeSeries=False, **clock),
                                          REPLACEMENT: dict(receiptSha256=REPLACEMENT_CLOCK,
                                                            eligibleBeforeSeries=False, **replacement),
                                          RESERVE: dict(receiptSha256=RESERVE_CLOCK,
                                                        eligibleBeforeSeries=False, **reserve)})
    revised = plan(provider_root, observations, inspect_series=SERIES)
    table = revised.pop('table')
    require(revised['common'] == queue['common'] and revised['verifiedSeries'] == queue['verifiedSeries']
            and SERIES not in revised['verifiedSeries'] and not revised['strictEligibleMaps']
            and table['orders'] == prior['featureOrder'] and table['rows'] == prior['rows'],
            'Late input table differs after an ineligible receipt')
    diagnostic = revised['seriesDiagnostic']
    rejected = {DONOR, REPLACEMENT, RESERVE}
    require(rejected <= set(diagnostic['rejectedClockIds'])
            and all(rejected.isdisjoint(row['historyIds']) for row in diagnostic['potential'].values()),
            'Late receipt entered potential history')
    return dict(format='h3-wallachia-1145441-late-review-v1', scope=prior['scope'], seriesKey=SERIES,
                targetMapIds=candidate['targetMapIds'], cutoffAtUs=str(cutoff), previousCommon=queue['common'],
                statsDelaySeconds=clock['statsDateTime'] - cutoff // 10**6,
                replacementStatsDelaySeconds=replacement['statsDateTime'] - cutoff // 10**6,
                reserveStatsDelaySeconds=reserve['statsDateTime'] - cutoff // 10**6,
                **observations, reusedHeaderSha256={DONOR: donor_header['headerSha256'],
                                                     REPLACEMENT: replacement_header['headerSha256']},
                revised=revised, strictEligibleMaps=0, tableUnchanged=True,
                evidenceCaptureRequests={'replay': 3, 'stratz': 3}, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**revised['inputs'], PRIOR[0].name: PRIOR[1], LATE[0].name: LATE[1],
                        BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
