"""Reproduce the DreamLeague validation queue with the archived 6791 client profile."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_series_requests import EVENTS
from review_h3_birmingham_1078322 import add_observations
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC, LEAGUE
from review_h3_dreamleague_6791 import (
    BUILD, CACHE, DOTABUFF, FILES, LATEST, REPORT as PROFILE_REPORT, TRACKER, read_archived_profile,
)
from review_h3_dreamleague_validation_packet import PACKETS, plan_event
from review_h3_ewc_calibration_batch import PLAN, prior_evidence
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save


PROFILE = (PROFILE_REPORT, 'dfdebec1eba4e427a21b6ceb1bb6bb4ae67ae051069e7c7596316f323c157f92')
BASE = (PACKETS['1097371-alternate'].output, 'db553ec7f229103e1555a7b259121c5954dbc5e555b4903c5fa8a23ab91ca5c2')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-6791-queue.json')


def load_context():
    profile, baseline, queue, catalogue = (read_pinned(*pin) for pin in (PROFILE, BASE, PLAN, EVENTS))
    require(profile['sourcePinsSha256'] == baseline['sourcePinsSha256'] == queue['sourcePinsSha256']
            == digest(PINS.read_bytes()), 'H3 corpus changed')
    sources = load_sources()
    metadata, profiles = read_archived_profile(
        sources, build=BUILD, cache=CACHE, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    metadata['matches6790'] = metadata['resource']['sha256'] == digest(sources['6790'])
    require(profile['client'] == metadata and profile['sourceFiles'] == FILES, 'Archived client proof changed')

    builds, clocks, coverage = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    prior = PACKETS['1097371-alternate'].prior
    for pin in prior:
        add_observations(read_pinned(*pin), builds, clocks)
    add_observations(baseline, builds, clocks)
    coverage['validation'] = baseline['windows']['validation']['after']
    return queue, catalogue, sources, {BUILD: profiles}, builds, clocks, baseline, coverage


def review(root):
    queue, catalogue, sources, verified, builds, clocks, baseline, _ = load_context()
    profile = read_pinned(*PROFILE)
    _, before = audit_rows(sources, builds, clocks)
    require(plan_event(before, queue, catalogue, sources, builds, clocks) == baseline['nextPlan'],
            'Archived DreamLeague queue changed')
    audit, after = audit_rows(sources, builds, clocks, verified_client_profiles=verified)
    require({mid for mid, row in after.items() if row['complete']}
            == {mid for mid, row in before.items() if row['complete']}, 'Profile changed covered maps')
    event = plan_event(after, queue, catalogue, sources, builds, clocks, verified_client_profiles=verified)

    maps = index(sources['history']['maps'])
    locators = {mid: dict(url=archived_replay_url(maps[mid], int(LEAGUE), archive_root=root),
                          sourceSha256=maps[mid]['receiptSha256'])
                for batch in event['batches'] for mid in batch['headerIds']}
    inputs = {path.as_posix() if isinstance(path, Path) else path: sha
              for path, sha in (*PACKETS['1097371-alternate'].prior, PROFILE, BASE, PLAN, EVENTS)}
    return dict(format='h3-dreamleague-6791-queue-v1', scope='exposed_development_only', inputs=inputs,
                sourcePinsSha256=baseline['sourcePinsSha256'], client=profile['client'], sourceFiles=FILES,
                validationWholeSeries=baseline['validationWholeSeries']['after'],
                strictEligibleMaps=audit['strictEligibleMaps'], previousExcluded=baseline['nextPlan']['excluded'],
                nextPlan=event, replayLocators=locators, replayAndStratzRequests=0,
                trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('verify', 'write'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = review(args.archive_root)
    if args.mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published DreamLeague 6791 queue differs')
    print(json.dumps(result['nextPlan']))
