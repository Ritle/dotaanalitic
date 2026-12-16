"""Replay the three Wallachia 9 headers and the decisive pre-series STRATZ receipt."""

import argparse
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, digest, index
from build_h3_development_tables import BRIDGE, EVIDENCE
from plan_h3_late_recovery import TABLE, plan
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_late_pilot_builds import LIMIT, captured_header, read_pinned, require


PRIOR = (EVIDENCE / 's3-04-h3-late-recovery-queue.json',
         'fffcd8840935bd30545aba8d29031edab64a0dbc4f64556d040f3cc0095528f6')
SERIES = '["opendota","1144740"]'
LEAGUE, BUILD, DONOR = '20279', '6934', '9006147431'
CLOCK = '9cca55bce37a21ed73a88d7218a557f30927e69beed0b7fbacff48856af36ada'
HEADERS = {
    DONOR: 'f1174159db98ee6e3015afeae363a3db91aa4625a8a73b3609f339cac3e591da',
    '9008413867': '7c691a1bb803160b5ff8df928afb8ec3a86fb0e478606b631f4cbd16f2776d40',
    '9008510292': 'ab4abf5a0698e3658f74e8f3d94874096c9c7c35c727378af2932f1caad678f8',
}


def load_maps(prior):
    pins = PINS.read_bytes()
    require(digest(pins) == prior['inputs'][PINS.name], 'Different history source pins')
    history = json.loads(pins)['history']
    return index(read_pinned(history['path'], history['sha256'])['maps'])


def verify_headers(maps, candidate, provider_root, receipt_root, header_pins, *, receipt_filenames=None):
    headers = {}
    for mid, sha in header_pins.items():
        raw, url = archived_replay_receipt(maps[mid], int(candidate['providerLeagueId']), archive_root=provider_root)
        filename = (receipt_filenames or {}).get(mid, f'{mid}.json')
        receipt = read_pinned(receipt_root / 'direct-replays' / filename, sha)
        checked = captured_header(mid, maps[mid], receipt)
        response_range = re.fullmatch(rf'bytes 0-{LIMIT - 1}/(\d+)', receipt.get('contentRange', ''))
        require(checked['url'] == url and digest(raw) == candidate['archivedLocatorSha256'][mid]
                and checked['httpStatus'] == 206 and receipt['etag'] and response_range
                and int(response_range[1]) >= LIMIT and checked['serverBuild'] == candidate['buildHypothesis'],
                'Replay proof differs from the pilot')
        headers[mid] = dict(seriesId=maps[mid]['seriesId'], locatorSha256=digest(raw), receiptSha256=sha,
                            compressedPrefixSha256=receipt['sha256'], serverBuild=checked['serverBuild'],
                            headerSha256=checked['headerSha256'], httpStatus=checked['httpStatus'],
                            fetchedAt=checked['fetchedAt'])
    return headers


def build(provider_root, receipt_root):
    prior = read_pinned(*PRIOR)
    candidate = prior['queue'][0]
    require(prior['strictEligibleMaps'] == 0 and prior['nextSeries'] == candidate['seriesKey'] == SERIES
            and candidate['providerLeagueId'] == LEAGUE and candidate['buildHypothesis'] == BUILD
            and set(candidate['headerIds']) == HEADERS.keys() and candidate['possibleClockIds'] == [DONOR],
            'Pinned Wallachia pilot differs')
    maps = load_maps(prior)
    headers = verify_headers(maps, candidate, provider_root, receipt_root, HEADERS)
    cutoff = int(candidate['cutoffAtUs'])
    require(int(maps[DONOR]['completedAtUs']) < cutoff
            and all(maps[mid]['seriesId'] == '1144740' for mid in candidate['targetMapIds'])
            and min(int(maps[mid]['startedAtUs']) for mid in candidate['targetMapIds']) == cutoff,
            'Series cutoff differs')
    clock = clock_row(maps[DONOR], read_pinned(receipt_root / f'stratz-{DONOR}.json', CLOCK),
                      earlier=True, league=int(LEAGUE), version=190)
    require(processed_before(clock, cutoff), 'History was processed after the series cutoff')
    observations = dict(headers=headers, historicalClocks={DONOR: dict(receiptSha256=CLOCK, **clock)})
    revised = plan(provider_root, observations)
    table = revised.pop('table')
    common = read_pinned(*TABLE)
    old = index([row for row in common['rows'] if row['window'] == revised['window']])
    new = index(table['rows'])
    additions = set(revised['newVerifiedMapIds'])
    require(set(candidate['targetMapIds']) <= additions == new.keys() - old.keys()
            and old.keys() <= new.keys() and SERIES in revised['verifiedSeries']
            and not revised['strictEligibleMaps'], 'Restored series differs')
    h2 = len(table['orders']['H2'])
    h3 = len(table['orders']['H3'])
    require(all(old[mid]['inputs'][:h2] == new[mid]['inputs'][:h2]
                and old[mid]['inputs'][h3:] == new[mid]['inputs'][h3:] for mid in old),
            'Existing H2 or profile inputs changed')
    return dict(format='h3-wallachia-1144740-late-extension-v1', scope=prior['scope'], seriesKey=SERIES,
                cutoffAtUs=str(cutoff), targetMapIds=candidate['targetMapIds'], previousCommon=prior['common'],
                clockLeadSeconds=cutoff // 10**6 - max(clock['parsedDateTime'], clock['statsDateTime']),
                **observations, replacedWindow=revised['window'], revised=revised,
                previousH3InputsChanged=sorted(mid for mid in old if old[mid]['inputs'] != new[mid]['inputs']),
                featureOrder=table['orders'], rows=table['rows'], strictEligibleMaps=0,
                evidenceCaptureRequests={'replay': 3, 'stratz': 1}, trainingPerformed=False,
                independentTestPerformed=False, deployable=False,
                inputs={**revised['inputs'], PRIOR[0].name: PRIOR[1], BRIDGE.name: digest(BRIDGE.read_bytes())})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider_root', type=Path)
    parser.add_argument('receipt_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.provider_root, args.receipt_root), indent=2, allow_nan=False))
