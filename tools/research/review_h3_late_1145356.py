"""Recheck the Wallachia 9 queue after reading the series headers and history clocks."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_bracket_requests import FIRST
from plan_h3_late_recovery import plan
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_late_1144740 import BUILD, LEAGUE, load_maps, verify_headers
from review_h3_late_pilot_builds import read_pinned, require


PRIOR = (EVIDENCE / 's3-04-h3-wallachia-1144740-late-extension.json',
         'cf8b279cfa4bd7eaec79a3411910d093ec00bcafdbb32c859f204f20bafbd085')
SERIES = '["opendota","1145356"]'
DONOR = '9007989894'
CLOCK = 'e5293b0ccde0ade08b23f2d04aaebf4e58e30dddb4d4a15082ac1ee09effb7bf'
REPLACEMENT = '9008041645'
REPLACEMENT_CLOCK = '23804d04b13dfd04a6d622258ed69da29018182b95d11735f7611059fc1ed536'
SECOND = (EVIDENCE / 's3-04-h3-second-batches.json',
          '983ce97da3b80a76b44e97fc6371a1e65fb9d70bdd0a95aa90ead444ecff9d62')
HEADERS = {
    '9010695310': 'a5e34481efdac3c86299a505f55df846fd01d1166e1b67cfcd8bcbfe160be806',
    '9010740459': '8266c67dda307a664f59938a99987563244fd7de3adeb008d2849d2e09fbc13e',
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
    archived_header = read_pinned(*FIRST)['headers'][DONOR]
    require(archived_header['serverBuild'] == BUILD and archived_header['httpStatus'] == 206,
            'Historical replay build differs')
    cutoff = int(candidate['cutoffAtUs'])
    require(int(maps[DONOR]['completedAtUs']) < cutoff
            and all(maps[mid]['seriesId'] == '1145356' for mid in headers)
            and min(int(maps[mid]['startedAtUs']) for mid in headers) == cutoff,
            'Series cutoff differs')
    clock = clock_row(maps[DONOR], read_pinned(receipt_root / f'stratz-{DONOR}.json', CLOCK),
                      earlier=True, league=int(LEAGUE), version=190)
    require(clock['parsedDateTime'] * 10**6 < cutoff <= clock['statsDateTime'] * 10**6
            and not processed_before(clock, cutoff), 'History availability differs')
    observed_clock = dict(receiptSha256=CLOCK, eligibleBeforeSeries=False, **clock)
    observations = dict(headers={**prior['headers'], **headers},
                        historicalClocks={**prior['historicalClocks'], DONOR: observed_clock})
    before = plan(provider_root, observations, inspect_series=SERIES)
    table = before.pop('table')
    require(before['common'] == queue['common'] and before['verifiedSeries'] == queue['verifiedSeries']
            and SERIES not in before['verifiedSeries'] and not before['strictEligibleMaps']
            and table['orders'] == prior['featureOrder'] and table['rows'] == prior['rows'],
            'Late input table differs after an ineligible receipt')
    diagnostic = before['seriesDiagnostic']
    require(DONOR in diagnostic['rejectedClockIds']
            and all(DONOR not in row['historyIds'] for row in diagnostic['potential'].values()),
            'Late STRATZ receipt entered potential history')
    replacement_plan = before['queue'][0]
    require(before['nextSeries'] == replacement_plan['seriesKey'] == SERIES
            and replacement_plan['headerIds'] == [] and replacement_plan['possibleClockIds'] == [REPLACEMENT]
            and replacement_plan['sourceChecks'] == 1, 'Cheapest replacement differs')
    replacement_header = read_pinned(*SECOND)['headers'][REPLACEMENT]
    require(replacement_header['serverBuild'] == BUILD and replacement_header['httpStatus'] == 206,
            'Replacement replay build differs')
    replacement = clock_row(maps[REPLACEMENT], read_pinned(receipt_root / f'stratz-{REPLACEMENT}.json', REPLACEMENT_CLOCK),
                            earlier=True, league=int(LEAGUE), version=190)
    require(processed_before(replacement, cutoff), 'Replacement history was processed after the series cutoff')
    observations['historicalClocks'][REPLACEMENT] = dict(receiptSha256=REPLACEMENT_CLOCK, eligibleBeforeSeries=True,
                                                         **replacement)
    revised = plan(provider_root, observations)
    table = revised.pop('table')
    old, new = index(prior['rows']), index(table['rows'])
    require(old.keys() <= new.keys() and new.keys() - old.keys() == set(candidate['targetMapIds'])
            and revised['verifiedSeries'].get(SERIES) == candidate['targetMapIds']
            and not revised['strictEligibleMaps'] and table['orders'] == prior['featureOrder'],
            'Restored series differs')
    h2 = len(table['orders']['H2'])
    h3 = len(table['orders']['H3'])
    require(all(old[mid]['inputs'][:h2] == new[mid]['inputs'][:h2]
                and old[mid]['inputs'][h3:] == new[mid]['inputs'][h3:] for mid in old),
            'Existing H2 or profile inputs changed')
    return dict(format='h3-wallachia-1145356-late-extension-v1', scope=prior['scope'], seriesKey=SERIES,
                targetMapIds=candidate['targetMapIds'], cutoffAtUs=str(cutoff),
                previousCommon=queue['common'], statsDelaySeconds=clock['statsDateTime'] - cutoff // 10**6,
                **observations, reusedHeaderSha256={DONOR: archived_header['headerSha256'],
                                                     REPLACEMENT: replacement_header['headerSha256']},
                beforeReplacement=dict(seriesDiagnostic=diagnostic, replacementPlan=replacement_plan),
                replacementClockLeadSeconds=cutoff // 10**6 - max(replacement['parsedDateTime'], replacement['statsDateTime']),
                revised=revised, strictEligibleMaps=0, featureOrder=table['orders'], rows=table['rows'],
                newCommonMapIds=sorted(new.keys() - old.keys()),
                previousH3InputsChanged=sorted(mid for mid in old if old[mid]['inputs'] != new[mid]['inputs']),
                evidenceCaptureRequests={'replay': 2, 'stratz': 2}, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**revised['inputs'], PRIOR[0].name: PRIOR[1], Path(FIRST[0]).name: FIRST[1],
                        SECOND[0].name: SECOND[1], BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
