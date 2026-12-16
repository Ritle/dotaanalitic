"""Replay the remaining timely-history check for Wallachia 9 series 1145441."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_late_recovery import plan
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_late_1144740 import BUILD, LEAGUE, load_maps, verify_headers
from review_h3_late_1145441 import PRIOR as FROZEN, SERIES
from review_h3_late_pilot_builds import read_pinned, require


PRIOR = (EVIDENCE / 's3-04-h3-wallachia-1145441-late-review.json',
         '0d264f8604689dc38a732d5216f41e25aaa3e60660d4c0621c57050ec7014791')
DONOR = '9007618767'
HEADER = '13125554712c9c01355b3249c32af90ef2599c7fcb83f1cc3f93d13baa3798ff'
CLOCK = '635c9c6589e35b3575d2e01731e76760013b84c6db7eeef3eff132a27cf48edc'


def build(provider_root, receipt_root):
    prior, frozen = read_pinned(*PRIOR), read_pinned(*FROZEN)
    queue = prior['revised']
    candidate = queue['queue'][0]
    require(prior['strictEligibleMaps'] == 0 and prior['tableUnchanged']
            and prior['inputs'][FROZEN[0].name] == FROZEN[1]
            and queue['common'] == frozen['revised']['common']
            and queue['nextSeries'] == candidate['seriesKey'] == SERIES
            and candidate['providerLeagueId'] == LEAGUE and candidate['buildHypothesis'] == BUILD
            and candidate['headerIds'] == candidate['possibleClockIds'] == [DONOR],
            'Pinned Wallachia reserve differs')
    maps = load_maps(prior)
    headers = verify_headers(maps, candidate, provider_root, receipt_root, {DONOR: HEADER})
    cutoff = int(candidate['cutoffAtUs'])
    require(int(maps[DONOR]['completedAtUs']) < cutoff
            and min(int(maps[mid]['startedAtUs']) for mid in prior['targetMapIds']) == cutoff,
            'Series cutoff differs')
    clock = clock_row(maps[DONOR], read_pinned(receipt_root / f'stratz-{DONOR}.json', CLOCK),
                      earlier=True, league=int(LEAGUE), version=190)
    require(processed_before(clock, cutoff), 'History was processed after the series cutoff')
    observations = dict(headers={**prior['headers'], **headers},
                        historicalClocks={**prior['historicalClocks'],
                                          DONOR: dict(receiptSha256=CLOCK, eligibleBeforeSeries=True, **clock)})
    revised = plan(provider_root, observations)
    table = revised.pop('table')
    old, new = index(frozen['rows']), index(table['rows'])
    additions = new.keys() - old.keys()
    require(old.keys() <= new.keys() and set(candidate['targetMapIds']) <= additions
            and revised['verifiedSeries'].get(SERIES) == candidate['targetMapIds']
            and not revised['strictEligibleMaps'] and table['orders'] == frozen['featureOrder'],
            'Restored series differs')
    h2 = len(table['orders']['H2'])
    h3 = len(table['orders']['H3'])
    require(all(old[mid]['inputs'][:h2] == new[mid]['inputs'][:h2]
                and old[mid]['inputs'][h3:] == new[mid]['inputs'][h3:] for mid in old),
            'Existing H2 or profile inputs changed')
    return dict(format='h3-wallachia-1145441-late-extension-v1', scope=prior['scope'], seriesKey=SERIES,
                targetMapIds=candidate['targetMapIds'], cutoffAtUs=str(cutoff), previousCommon=queue['common'],
                clockLeadSeconds=cutoff // 10**6 - max(clock['parsedDateTime'], clock['statsDateTime']),
                **observations, revised=revised, strictEligibleMaps=0, featureOrder=table['orders'], rows=table['rows'],
                newCommonMapIds=sorted(additions),
                previousH3InputsChanged=sorted(mid for mid in old if old[mid]['inputs'] != new[mid]['inputs']),
                evidenceCaptureRequests={'replay': 1, 'stratz': 1}, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**revised['inputs'], PRIOR[0].name: PRIOR[1], FROZEN[0].name: FROZEN[1],
                        BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
