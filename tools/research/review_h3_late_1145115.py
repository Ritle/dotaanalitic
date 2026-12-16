"""Replay the Wallachia 9 pilot for series 1145115 from pinned provider evidence."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_late_recovery import plan
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_late_1144740 import BUILD, LEAGUE, load_maps, verify_headers
from review_h3_late_pilot_builds import captured_header, read_pinned, require


PRIOR = (EVIDENCE / 's3-04-h3-wallachia-1145039-late-extension.json',
         'eb212eaa64e84c583c0e9bf16fb97a93b433562cd6efbb8e2e0e69d2f2b076d3')
SERIES = '["opendota","1145115"]'
DONOR = '9008413867'
CLOCK = '4e1ae6a83193d13d0aa53e7946f6ae35ab85ec9d5ed0e3a0660adcc8cb07f84a'
RETRIED = '9010021798'
INITIAL = '0a0f03f37e90d6fa6d7af5c55257fb88da92363b814617f97976672d1030f71a'
HEADERS = {
    '9009863450': '4670c6ce95c3fbf08d510f66d7e4b279f6af4b3411e037b9fae05d6fe038872d',
    RETRIED: '89e53ba96eb7177a09e64a9e40c68bf83d961ba2f857094054ddaf9d193801d3',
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
    headers = verify_headers(maps, candidate, provider_root, receipt_root, HEADERS,
                             receipt_filenames={RETRIED: f'{RETRIED}-retry.json'})
    initial = read_pinned(receipt_root / 'direct-replays' / f'{RETRIED}.json', INITIAL)
    failed = captured_header(RETRIED, maps[RETRIED], initial)
    require(failed['httpStatus'] is None and len(failed['attempts']) == 2, 'Initial transport failure differs')
    donor_header = prior['headers'][DONOR]
    require(donor_header['serverBuild'] == BUILD and donor_header['httpStatus'] == 206,
            'Historical replay build differs')
    cutoff = int(candidate['cutoffAtUs'])
    require(int(maps[DONOR]['completedAtUs']) < cutoff
            and all(maps[mid]['seriesId'] == '1145115' for mid in headers)
            and min(int(maps[mid]['startedAtUs']) for mid in headers) == cutoff,
            'Series cutoff differs')
    clock = clock_row(maps[DONOR], read_pinned(receipt_root / f'stratz-{DONOR}.json', CLOCK),
                      earlier=True, league=int(LEAGUE), version=190)
    require(processed_before(clock, cutoff), 'History was processed after the series cutoff')
    observations = dict(headers={**prior['headers'], **headers},
                        historicalClocks={**prior['historicalClocks'],
                                          DONOR: dict(receiptSha256=CLOCK, eligibleBeforeSeries=True, **clock)})
    revised = plan(provider_root, observations)
    table = revised.pop('table')
    old, new = index(prior['rows']), index(table['rows'])
    additions = new.keys() - old.keys()
    require(old.keys() <= new.keys() and set(candidate['targetMapIds']) <= additions
            and revised['verifiedSeries'].get(SERIES) == candidate['targetMapIds']
            and not revised['strictEligibleMaps'] and table['orders'] == prior['featureOrder'],
            'Restored series differs')
    h2 = len(table['orders']['H2'])
    h3 = len(table['orders']['H3'])
    require(all(old[mid]['inputs'][:h2] == new[mid]['inputs'][:h2]
                and old[mid]['inputs'][h3:] == new[mid]['inputs'][h3:] for mid in old),
            'Existing H2 or profile inputs changed')
    return dict(format='h3-wallachia-1145115-late-extension-v1', scope=prior['scope'], seriesKey=SERIES,
                targetMapIds=candidate['targetMapIds'], cutoffAtUs=str(cutoff), previousCommon=queue['common'],
                clockLeadSeconds=cutoff // 10**6 - max(clock['parsedDateTime'], clock['statsDateTime']),
                **observations, reusedDonorHeaderSha256=donor_header['headerSha256'],
                replayRetry=dict(matchId=RETRIED, initialReceiptSha256=INITIAL, failedTransports=2),
                revised=revised, strictEligibleMaps=0, featureOrder=table['orders'], rows=table['rows'],
                newCommonMapIds=sorted(additions),
                previousH3InputsChanged=sorted(mid for mid in old if old[mid]['inputs'] != new[mid]['inputs']),
                evidenceCaptureRequests={'replay': 4, 'stratz': 1}, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**revised['inputs'], PRIOR[0].name: PRIOR[1], BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
