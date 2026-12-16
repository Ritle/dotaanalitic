"""Verify exact-build and point-in-time draft history for TI calibration series 1130619."""

import argparse
import json
from pathlib import Path

from build_h3_development_tables import EVIDENCE
from review_h3_ti_1130669 import CLOCK_FILES as PRIOR_CLOCKS, PROFILE_FILES
from review_h3_ti_1130710 import NEW_CLOCK, NEW_DONOR, PARENT as EARLIER
from review_h3_ti_1130974 import review_blocked_series


PREVIOUS = (EVIDENCE / 's3-04-h3-ti-1130710.json',
            'd82b169b2553f3999413cd0840d1139d693df783db083cf488fb74a88e8d6f9a')
NEW_CLOCKS = {
    '8946161801': 'fd208f14757ad8d2c6d318a645c3bceb2bc44a5e9c4c864b514810c596d6c9e3',
    '8946227017': '965cb69fc0bb27afd07dedcb9c1106b1fbacf00c831f49a2a8f82996bc8c07a5',
}


def build(archive_root, provider_root, replay_cache, client_cache, direct_cache, prior_clock_cache, clock_cache):
    clock_files = {**NEW_CLOCKS, '8946285985': PRIOR_CLOCKS['8946285985'], NEW_DONOR: NEW_CLOCK}
    roots = {**dict.fromkeys(NEW_CLOCKS, clock_cache), NEW_DONOR: prior_clock_cache}
    return review_blocked_series(
        archive_root, provider_root, replay_cache, client_cache, direct_cache,
        series_id='1130619', server_build='6902', target_ids=['8946552436', '8946650558'],
        donor_ids=list(clock_files), profile_files=PROFILE_FILES, clock_files=clock_files,
        previous=PREVIOUS, clock_roots=roots, other_clock_reports=(EARLIER,))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'client_cache', 'direct_cache',
                'prior_clock_cache', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.client_cache,
                           args.direct_cache, args.prior_clock_cache, args.clock_cache), indent=2, allow_nan=False))
