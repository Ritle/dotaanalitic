"""Verify exact-build and point-in-time draft history for TI calibration series 1130641."""

import argparse
import json
from pathlib import Path

from build_h3_development_tables import EVIDENCE
from review_h3_ti_1130619 import NEW_CLOCKS as CLOCKS_1130619, PREVIOUS
from review_h3_ti_1130669 import CLOCK_FILES as PRIOR_CLOCKS, PROFILE_FILES
from review_h3_ti_1130710 import NEW_CLOCK, NEW_DONOR, PARENT as EARLIER
from review_h3_ti_1130974 import review_blocked_series


REPORT_1130619 = (EVIDENCE / 's3-04-h3-ti-1130619.json',
                  'e3d29864395fe8d9eaf9b7e245bdefe451c8570f4b2c587e79c8e36523512719')
NEW_CLOCKS = {
    '8946161784': '76c9a88a9a8e0b6eb5b989f3a6b01130189b3b2ecee5e93cf1cfb4e9d0180f36',
    '8946260898': 'e5906a256e00a2838c2e7386b47c8f2a5c625a5ffc7a11afb76450082ebd4a34',
}


def build(archive_root, provider_root, replay_cache, client_cache, direct_cache,
          clock_cache_1130710, clock_cache_1130619, clock_cache):
    clock_files = {
        '8946161801': CLOCKS_1130619['8946161801'], **NEW_CLOCKS,
        '8946285985': PRIOR_CLOCKS['8946285985'], NEW_DONOR: NEW_CLOCK, '8946552436': PRIOR_CLOCKS['8946552436'],
    }
    roots = {**dict.fromkeys(NEW_CLOCKS, clock_cache), NEW_DONOR: clock_cache_1130710,
             '8946161801': clock_cache_1130619}
    return review_blocked_series(
        archive_root, provider_root, replay_cache, client_cache, direct_cache,
        series_id='1130641', server_build='6902', target_ids=['8946648249', '8946758310', '8946889239'],
        donor_ids=list(clock_files), profile_files=PROFILE_FILES, clock_files=clock_files,
        previous=PREVIOUS, clock_roots=roots, other_clock_reports=(EARLIER, REPORT_1130619))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'client_cache', 'direct_cache',
                'clock_cache_1130710', 'clock_cache_1130619', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.client_cache,
                           args.direct_cache, args.clock_cache_1130710, args.clock_cache_1130619,
                           args.clock_cache), indent=2, allow_nan=False))
