"""Reproduce the Wallachia 9 series 1145064 extension from two pinned replays."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_late_recovery import plan
from review_h3_late_1144740 import BUILD, LEAGUE, load_maps, verify_headers
from review_h3_late_pilot_builds import read_pinned, require


PRIOR = (Path(__file__).resolve().parents[2] / EVIDENCE / 's3-04-h3-wallachia-1145441-late-extension.json',
         'd7d976b385ab8504ce73beccfd84d3ba570df0f1beacc7bcc1d5a5dbcc8d87da')
SERIES = '["opendota","1145064"]'
HEADERS = {
    '9009679500': '3f6e25472a33159eed2c2cec4c3d5e04d42689eae4764b5a4a6513635d596837',
    '9009814362': 'd8b849b42642de98b309fae49f7d75fcbcb05e6535911593014afe8f6c491657',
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
    require(all(row['seriesId'] == '1145064' for row in headers.values())
            and min(int(maps[mid]['startedAtUs']) for mid in headers) == cutoff,
            'Series cutoff differs')
    observations = dict(headers={**prior['headers'], **headers}, historicalClocks=prior['historicalClocks'])
    revised = plan(provider_root, observations)
    table = revised.pop('table')
    old, new = index(prior['rows']), index(table['rows'])
    additions = new.keys() - old.keys()
    require(queue['common'] == {'maps': 25, 'wholeSeries': 12}
            and revised['common'] == {'maps': 27, 'wholeSeries': 13}
            and additions == set(target_ids) and revised['verifiedSeries'].get(SERIES) == target_ids
            and all(new.get(mid) == row for mid, row in old.items())
            and all(new[mid]['featureHistoryCutoffAtUs'] == str(cutoff) for mid in target_ids)
            and not revised['strictEligibleMaps'] and table['orders'] == prior['featureOrder'],
            'Restored series or previous rows differ')
    return dict(format='h3-wallachia-1145064-late-extension-v1', scope=prior['scope'], seriesKey=SERIES,
                cutoffAtUs=str(cutoff), targetMapIds=target_ids, previousCommon=queue['common'],
                **observations, revised=revised, featureOrder=table['orders'], rows=table['rows'],
                newCommonMapIds=target_ids, previousRowsUnchanged=True, strictEligibleMaps=0,
                evidenceCaptureRequests={'replay': 2, 'stratz': 0}, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**revised['inputs'], PRIOR[0].name: PRIOR[1], BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
