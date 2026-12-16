"""Verify exact-build and point-in-time draft history for TI calibration series 1130669."""

import argparse
import json
from pathlib import Path

from review_h3_ti_1130974 import review_blocked_series


PROFILE_FILES = {
    'steam.inf': '8c8043d0ae53252258edeb4fe8367619ac332c6661a24dea4719c8d25c23abbd',
    'pak01_dir.txt': 'd764735ed929a9b4f986b97ee4cb334886772cca117558002166a066e7bd45fc',
    'npc_heroes.txt': '03375c615ae05cc71ffedf3a9df407ba9925d31d42d864e6e449423bccad1b6f',
    'dotabuff-steam.inf': '3a0f902a45b6cc0eb92497ce00570d7d5409590f328d07b20dbec0f982d5b0aa',
}
CLOCK_FILES = {
    '8946285985': '35c6e31b9b1479c121dc4cc213246b3058dbd36d76032829bc4ee4d0650e403c',
    '8946288549': '972d02da78dbb48110253e5bb1669c5e2448767258d077a6e0e5f1866fba54a5',
    '8946552436': 'f9be255def78a0d42bf45f8e89356af3c4c592c92d18d8ea3f51dc48bd818d4f',
}


def build(archive_root, provider_root, replay_cache, client_cache, direct_cache):
    return review_blocked_series(
        archive_root, provider_root, replay_cache, client_cache, direct_cache,
        series_id='1130669', server_build='6902', target_ids=['8946740853', '8946860406', '8946996385'],
        donor_ids=list(CLOCK_FILES), profile_files=PROFILE_FILES, clock_files=CLOCK_FILES)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'client_cache', 'direct_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.client_cache,
                           args.direct_cache), indent=2, allow_nan=False))
