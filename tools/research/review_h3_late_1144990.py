"""Reproduce the Wallachia 9 series 1144990 extension from three pinned replays."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_late_recovery import plan
from review_h3_late_1144740 import BUILD, LEAGUE, load_maps, verify_headers
from review_h3_late_pilot_builds import read_pinned, require


PRIOR = (Path(__file__).resolve().parents[2] / EVIDENCE / 's3-04-h3-wallachia-1144805-late-extension.json',
         'a6de17277115c66c10a925213dd6825d367d44a68de01c525b57768a0485b82f')
SERIES_ID = '1144990'
SERIES = '["opendota","1144990"]'
HEADERS = {
    '9009368871': 'c8fc4077df5cede2dbcfabc61fc18e32ee2d403cd614119d20bcabecf20d7046',
    '9009436210': '34d0db7f081d7eac806d6b398ae2c42fd4ce33505ac8685ca14008d9d6c1627e',
    '9009540955': '77ffb282f35c510fe0f93398a67511f206c1babc70324d48acc6b5fc353089d8',
}


def build(provider_root, receipt_root):
    prior = read_pinned(*PRIOR)
    queue = prior['revised']
    candidate = queue['queue'][0]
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
    require(queue['common'] == {'maps': 29, 'wholeSeries': 14}
            and revised['common'] == {'maps': 32, 'wholeSeries': 15}
            and new.keys() - old.keys() == set(target_ids) and revised['verifiedSeries'].get(SERIES) == target_ids
            and all(new.get(mid) == row for mid, row in old.items())
            and all(new[mid]['featureHistoryCutoffAtUs'] == str(cutoff) for mid in target_ids)
            and not revised['strictEligibleMaps'] and table['orders'] == prior['featureOrder'],
            'Restored series or previous rows differ')
    return dict(format='h3-wallachia-1144990-late-extension-v1', scope=prior['scope'], seriesKey=SERIES,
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
