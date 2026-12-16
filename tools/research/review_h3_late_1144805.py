"""Reproduce the Wallachia 9 series 1144805 extension from pinned receipts."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_late_recovery import plan
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_late_1144740 import BUILD, LEAGUE, load_maps, verify_headers
from review_h3_late_pilot_builds import read_pinned, require


PRIOR = (Path(__file__).resolve().parents[2] / EVIDENCE / 's3-04-h3-wallachia-1145064-late-extension.json',
         '8fd2d4eafc4bb7eec04f6a71d2bbc2ed9ef5864e3d59f0b8d0c1abf31e5dd85b')
SERIES = '["opendota","1144805"]'
DONOR, FIRST_RESERVE, ACCEPTED = '9008510292', '9005944925', '9006010487'
CLOCKS = {
    DONOR: '5906fa2edd65c9927564c37ea629471c2615b1a0e9743754ab6b748886c95cac',
    FIRST_RESERVE: '5b9ddeaafe9e70c143a22d60f0caf516939c62696bad78af2af8e1f75b666d2c',
    ACCEPTED: 'a47c9094ef0b1fb200675e15a32013b6edb0a47c7c294834fa64861ffd7276ea',
}
HEADERS = {
    '9008635677': '8282238d0702987ceedec577263f7403d92054f598b9a992e1f1abb5175b316b',
    '9008730653': 'fc8f304542284a1c440bcc4047c59d0d592171b870770e7d333d88de358e2ffa',
}
RESERVE_HEADERS = {
    FIRST_RESERVE: 'e9b8c6de967396bd8492adbd50d7f5f8997b0488c02346029cc29e3a54b18a9b',
    ACCEPTED: '0954d5a6d243016c139ce6710cb0e5bb144d0733852e6374194f69eabd44b0e9',
}


def build(provider_root, receipt_root):
    prior = read_pinned(*PRIOR)
    queue = prior['revised']
    candidate = queue['queue'][0]
    target_ids = list(HEADERS)
    require(prior['strictEligibleMaps'] == 0 and queue['nextSeries'] == candidate['seriesKey'] == SERIES
            and candidate['providerLeagueId'] == LEAGUE and candidate['buildHypothesis'] == BUILD
            and candidate['targetMapIds'] == candidate['headerIds'] == target_ids
            and candidate['possibleClockIds'] == [DONOR] and CLOCKS.keys().isdisjoint(prior['historicalClocks']),
            'Pinned Wallachia candidate differs')
    maps = load_maps(prior)
    headers = verify_headers(maps, candidate, provider_root, receipt_root, HEADERS)
    reserve_scope = dict(candidate, archivedLocatorSha256={mid: maps[mid]['receiptSha256'] for mid in RESERVE_HEADERS})
    reserve_headers = verify_headers(maps, reserve_scope, provider_root, receipt_root, RESERVE_HEADERS)
    donor_header = prior['headers'][DONOR]
    cutoff = int(candidate['cutoffAtUs'])
    require(donor_header['serverBuild'] == BUILD and donor_header['httpStatus'] == 206
            and all(int(maps[mid]['completedAtUs']) < cutoff for mid in CLOCKS)
            and all(row['seriesId'] == '1144805' for row in headers.values())
            and min(int(maps[mid]['startedAtUs']) for mid in headers) == cutoff, 'Series cutoff or donor differs')
    clocks = {}
    for mid, sha in CLOCKS.items():
        clock = clock_row(maps[mid], read_pinned(receipt_root / f'stratz-{mid}.json', sha),
                          earlier=True, league=int(LEAGUE), version=190)
        eligible = processed_before(clock, cutoff)
        require(eligible == (mid == ACCEPTED), 'Donor processing time differs')
        clocks[mid] = dict(receiptSha256=sha, eligibleBeforeSeries=eligible, **clock)
    observations = dict(headers={**prior['headers'], **headers, **reserve_headers},
                        historicalClocks={**prior['historicalClocks'], **clocks})
    revised = plan(provider_root, observations)
    table = revised.pop('table')
    old, new = index(prior['rows']), index(table['rows'])
    additions = new.keys() - old.keys()
    require(revised['verifiedSeries'].get(SERIES) == target_ids and additions == set(target_ids)
            and all(ACCEPTED in new[mid]['historyIds'] and {DONOR, FIRST_RESERVE}.isdisjoint(new[mid]['historyIds'])
                    and new[mid]['featureHistoryCutoffAtUs'] == str(cutoff) for mid in target_ids)
            and not revised['strictEligibleMaps'] and table['orders'] == prior['featureOrder'],
            'Restored series or cutoff differs')
    h2 = len(table['orders']['H2'])
    h3 = len(table['orders']['H3'])
    require(old.keys() <= new.keys() and all(old[mid]['inputs'][:h2] == new[mid]['inputs'][:h2]
                and old[mid]['inputs'][h3:] == new[mid]['inputs'][h3:] for mid in old),
            'Previous rows lost or previous H2/profile inputs changed')
    return dict(format='h3-wallachia-1144805-late-extension-v1', scope=prior['scope'], seriesKey=SERIES,
                cutoffAtUs=str(cutoff), targetMapIds=target_ids, previousCommon=queue['common'],
                acceptedHistoryId=ACCEPTED,
                processingLeadSeconds={mid: cutoff // 10**6 - max(clock['parsedDateTime'], clock['statsDateTime'])
                                       for mid, clock in clocks.items()},
                **observations, reusedDonorHeaderSha256=donor_header['headerSha256'],
                revised=revised, featureOrder=table['orders'], rows=table['rows'],
                newCommonMapIds=sorted(additions),
                previousH3InputsChanged=sorted(mid for mid in old if old[mid]['inputs'] != new[mid]['inputs']),
                strictEligibleMaps=0, evidenceCaptureRequests={'replay': 4, 'stratz': 3},
                trainingPerformed=False, independentTestPerformed=False, deployable=False,
                inputs={**revised['inputs'], PRIOR[0].name: PRIOR[1], BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
