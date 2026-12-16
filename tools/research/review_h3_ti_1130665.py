"""Verify point-in-time draft history for TI calibration series 1130665."""

import argparse
import json
from pathlib import Path

from build_h3_development_tables import EVIDENCE
from review_h3_ti_1130619 import NEW_CLOCKS as CLOCKS_1130619, PREVIOUS
from review_h3_ti_1130641 import REPORT_1130619
from review_h3_ti_1130669 import CLOCK_FILES as PRIOR_CLOCKS, PROFILE_FILES
from review_h3_ti_1130710 import NEW_CLOCK, NEW_DONOR, PARENT as EARLIER
from review_h3_ti_1130974 import review_blocked_series


REPORT_1130641 = (EVIDENCE / 's3-04-h3-ti-1130641.json',
                  '83fb577f2830cc52301a9760d471a3402f549c4b0159294947b3d13f73982c61')
NEW_CLOCKS = {
    '8946161660': 'd44b5c4f821444b1dc73cc2ef2eb4869a5c9a91fce823c2ececd725125caeb2c',
    '8946416702': '3030be4d04c7b16183730ca4a0e5ec884f4dc8ee15ff09fde91ac6ea3df46be6',
}


def build(archive_root, provider_root, replay_cache, client_cache, direct_cache,
          clock_cache_1130710, clock_cache_1130619, clock_cache):
    clock_files = {
        '8946161660': NEW_CLOCKS['8946161660'], '8946161801': CLOCKS_1130619['8946161801'],
        '8946285985': PRIOR_CLOCKS['8946285985'], NEW_DONOR: NEW_CLOCK,
        '8946416702': NEW_CLOCKS['8946416702'], '8946552436': PRIOR_CLOCKS['8946552436'],
    }
    roots = {**dict.fromkeys(NEW_CLOCKS, clock_cache), NEW_DONOR: clock_cache_1130710,
             '8946161801': clock_cache_1130619}
    return review_blocked_series(
        archive_root, provider_root, replay_cache, client_cache, direct_cache,
        series_id='1130665', server_build='6902', target_ids=['8946735226', '8946872708', '8947008125'],
        donor_ids=list(clock_files), profile_files=PROFILE_FILES, clock_files=clock_files,
        previous=PREVIOUS, clock_roots=roots, other_clock_reports=(EARLIER, REPORT_1130619, REPORT_1130641))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'client_cache', 'direct_cache',
                'clock_cache_1130710', 'clock_cache_1130619', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.client_cache,
                           args.direct_cache, args.clock_cache_1130710, args.clock_cache_1130619,
                           args.clock_cache), indent=2, allow_nan=False))
