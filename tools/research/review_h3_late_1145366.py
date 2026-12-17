"""Reproduce the last queued Wallachia 9 extension from three pinned replays."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_late_recovery import plan
from review_h3_late_1144740 import BUILD, LEAGUE, load_maps, verify_headers
from review_h3_late_pilot_builds import read_pinned, require


PRIOR = (Path(__file__).resolve().parents[2] / EVIDENCE / 's3-04-h3-wallachia-1144990-late-extension.json',
         'f9942008036689a1e5bcf9cc5760c48e4d6797b53f3c97083c56e5c65186ea5a')
SERIES_ID = '1145366'
SERIES = '["opendota","1145366"]'
HEADERS = {
    '9010793762': '02f48678a269d3ec2573b17de67c1a48f4b7c651a41832eb90c8bd098cc6e516',
    '9010850705': '3d9ea22a9a683d6a2ee96499797128ef29e14ae4dfc5804964547acb738fc1e5',
    '9010940591': '0557123417457b9fca77bcbe4e77570da74a97b1df2237722c09361c6c96f81d',
}


def build(provider_root, receipt_root):
    prior = read_pinned(*PRIOR)
    queue = prior['revised']
    candidate, = queue['queue']
    target_ids = list(HEADERS)
    require(prior['strictEligibleMaps'] == 0 and queue['nextSeries'] == candidate['seriesKey'] == SERIES
            and candidate['providerLeagueId'] == LEAGUE and candidate['buildHypothesis'] == BUILD
            and candidate['targetMapIds'] == candidate['headerIds'] == target_ids
            and not candidate['possibleClockIds'] and not candidate['missingLocatorIds'],
            'Pinned Wallachia candidate differs')
    maps = load_maps(prior)
    headers = verify_headers(maps, candidate, provider_root, receipt_root, HEADERS)
    cutoff = int(candidate['cutoffAtUs'])
    require(all(row['seriesId'] == SERIES_ID for row in headers.values())
            and min(int(maps[mid]['startedAtUs']) for mid in headers) == cutoff,
            'Series cutoff differs')
    observations = dict(headers={**prior['headers'], **headers}, historicalClocks=prior['historicalClocks'])
    revised = plan(provider_root, observations)
    table = revised.pop('table')
    old, new = index(prior['rows']), index(table['rows'])
    require(queue['common'] == {'maps': 32, 'wholeSeries': 15}
            and revised['common'] == {'maps': 35, 'wholeSeries': 16}
            and new.keys() - old.keys() == set(target_ids) and revised['verifiedSeries'].get(SERIES) == target_ids
            and all(new.get(mid) == row for mid, row in old.items())
            and all(new[mid]['featureHistoryCutoffAtUs'] == str(cutoff) for mid in target_ids)
            and table['orders'] == prior['featureOrder'] and not revised['strictEligibleMaps'],
            'Restored series or previous rows differ')
    return dict(format='h3-wallachia-1145366-late-extension-v1', scope=prior['scope'], seriesKey=SERIES,
                cutoffAtUs=str(cutoff), targetMapIds=target_ids, previousCommon=queue['common'],
                **observations, revised=revised, featureOrder=table['orders'], rows=table['rows'],
                newCommonMapIds=target_ids, previousRowsUnchanged=True, strictEligibleMaps=0,
                evidenceCaptureRequests={'replay': 3, 'stratz': 0}, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**revised['inputs'], PRIOR[0].name: PRIOR[1], BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
