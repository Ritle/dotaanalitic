"""Verify point-in-time draft history and the archive fallback for TI series 1130625."""

import argparse
import json
from pathlib import Path

from build_h3_development_tables import EVIDENCE
from review_h3_ti_1130619 import NEW_CLOCKS as CLOCKS_1130619, PREVIOUS
from review_h3_ti_1130622 import REPORT_1130665
from review_h3_ti_1130641 import REPORT_1130619
from review_h3_ti_1130665 import NEW_CLOCKS as CLOCKS_1130665, REPORT_1130641
from review_h3_ti_1130669 import CLOCK_FILES as PRIOR_CLOCKS, PROFILE_FILES
from review_h3_ti_1130710 import NEW_CLOCK, NEW_DONOR, PARENT as EARLIER
from review_h3_ti_1130974 import review_blocked_series


REPORT_1130622 = (EVIDENCE / 's3-04-h3-ti-1130622.json',
                  '34f4925ac826358eca75cdd65324c0968cd64ff05a05983ac4dcdca9f2f9331d')
NEW_CLOCKS = {
    '8946228708': '0bb41d2cc664b4936aaaa7299693caf53c5cc468ae40f5b173ba77821e05542e',
    '8946283971': '45ae45970e52705169ff24ced7c885c9d6609dc70180c8d8180e36dfb13aa2d7',
    '8946337070': '4c0d54f4de89c82bab10db9756abd2ee2d8804394ff0f1ee3d1cebac092445ca',
    '8946428867': '1c2f5276c63e70c7daa25faa1fd7178b16a4c25af9241ccc9e5873fee301ce17',
}


def build(archive_root, provider_root, replay_cache, client_cache, direct_cache,
          clock_cache_1130710, clock_cache_1130619, clock_cache_1130665, clock_cache):
    clock_files = {
        '8946161801': CLOCKS_1130619['8946161801'], **NEW_CLOCKS,
        '8946285985': PRIOR_CLOCKS['8946285985'], NEW_DONOR: NEW_CLOCK, '8946416702': CLOCKS_1130665['8946416702'],
    }
    roots = {**dict.fromkeys(NEW_CLOCKS, clock_cache), NEW_DONOR: clock_cache_1130710,
             '8946161801': clock_cache_1130619, '8946416702': clock_cache_1130665}
    return review_blocked_series(
        archive_root, provider_root, replay_cache, client_cache, direct_cache,
        series_id='1130625', server_build='6902', target_ids=['8946572751', '8946690366'],
        donor_ids=sorted(clock_files), profile_files=PROFILE_FILES, clock_files=clock_files,
        previous=PREVIOUS, clock_roots=roots,
        other_clock_reports=(EARLIER, REPORT_1130619, REPORT_1130641, REPORT_1130665, REPORT_1130622))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'client_cache', 'direct_cache',
                'clock_cache_1130710', 'clock_cache_1130619', 'clock_cache_1130665', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.client_cache,
                           args.direct_cache, args.clock_cache_1130710, args.clock_cache_1130619,
                           args.clock_cache_1130665, args.clock_cache), indent=2, allow_nan=False))
