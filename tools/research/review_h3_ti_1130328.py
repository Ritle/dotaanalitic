"""Verify the processing cutoff of the indispensable source for TI series 1130328."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index
from build_h3_development_tables import EVIDENCE, micros
from review_h3_birmingham_build import archived_replay_url
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from review_h3_ti_calibration import LEAGUE


PARENT = (EVIDENCE / 's3-04-h3-ti-6901-shared-history.json',
          '888aa65f0a7408a7e05bdf9f11c16d5051b5ba347083d5269797f645b49e29fa')
SERIES = '1130328'
DONOR = '8944680063'
CLOCK_SHA = '940866af5fce9e725190956a7457c140a89d24d9f73ba2e46956a41a80498714'
REPLAY_SHA = '7a183c3bb7cb9e971a7d9b2b2c042f80b724f404dadf81836bb73441e89d2a49'


def build(archive_root, provider_root, cache):
    parent = read_pinned(*PARENT)
    pins = PINS.read_bytes()
    require(parent['inputs'][PINS.name] == digest(pins) and parent['strictEligibleMaps'] == 0,
            'Calibration baseline differs')
    earlier = parent['series'][SERIES]
    require(earlier['essentialSourceIds'] == [DONOR] and not earlier['timelyHistoryIds'],
            'Required source differs')
    spec = json.loads(pins)['history']
    maps = index(read_pinned(archive_root / spec['path'], spec['sha256'])['maps'])
    targets = [maps[mid] for mid in earlier['targetMapIds']]
    prior_ids = earlier['remainingPotentialCoverage'][targets[0]['matchId']]['historyIds']
    require(sorted(prior_ids) == earlier['candidateHistoryIdsAfter'], 'Archive candidate set differs')
    prior = [maps[mid] for mid in prior_ids]
    donor = maps[DONOR]
    cutoff_at = earlier['cutoffAt']
    cutoff = micros(cutoff_at)
    require(all(row['seriesId'] == SERIES and row['isPro'] is True for row in targets)
            and cutoff == min(int(row['startedAtUs']) for row in targets)
            and all(row['seriesId'] != SERIES and row['isPro'] is True
                    and int(row['completedAtUs']) < cutoff for row in prior), 'Series cutoff differs')
    require(all(coverage(prior, target) == earlier['remainingPotentialCoverage'][target['matchId']]
                for target in targets), 'Previous archive coverage differs')

    receipt = read_pinned(cache / f'stratz-{DONOR}.json', CLOCK_SHA)
    version = parent['providerGameVersion']
    clock = clock_row(donor, receipt, earlier=True, league=int(LEAGUE), version=version['id'])
    require(all(type(clock[key]) is int and clock[key] * 10**6 > cutoff
                for key in ('parsedDateTime', 'statsDateTime')), 'History processing time differs')
    replay = captured_header(DONOR, donor, read_pinned(cache / f'{DONOR}-direct.json', REPLAY_SHA))
    require(replay['url'] == archived_replay_url(donor, int(LEAGUE), archive_root=provider_root)
            and replay['serverBuild'] is None, 'Replay evidence differs')

    reduced = [row for row in prior if row['matchId'] != DONOR]
    estimates = {target['matchId']: coverage(reduced, target) for target in targets}
    require(len(prior) == 17 and len(reduced) == 16 and any(not row['covered'] for row in estimates.values()),
            'Remaining archive could still support the series')
    return dict(format='h3-ti-1130328-calibration-review-v1', scope=parent['scope'], seriesId=SERIES,
                cutoffAt=cutoff_at, targetMapIds=earlier['targetMapIds'], requiredSourceId=DONOR,
                requiredSourceReplay=dict(receiptSha256=REPLAY_SHA, **replay),
                historicalClock=dict(receiptSha256=CLOCK_SHA, eligibleBeforeSeries=False, **clock),
                providerGameVersion=version, candidateHistoryIdsBefore=earlier['candidateHistoryIdsAfter'],
                candidateHistoryIdsAfter=sorted(row['matchId'] for row in reduced), remainingPotentialCoverage=estimates,
                targetBuildsChecked=0, verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0,
                strictEligibleMaps=0, trainingPerformed=False, deployable=False,
                inputs={PARENT[0].name: PARENT[1], PINS.name: digest(pins)})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.cache), indent=2, allow_nan=False))
