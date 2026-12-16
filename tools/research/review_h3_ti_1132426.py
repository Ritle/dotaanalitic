"""Verify the two indispensable sources for TI calibration series 1132426."""

import argparse
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index
from build_h3_development_tables import EVIDENCE, micros
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_ti_1132343 import BUILD
from review_h3_ti_calibration import LEAGUE, replay_checks


PARENT = (EVIDENCE / 's3-04-h3-ti-1132374.json',
          '0eb96b32ea948c9911e2a197e35af737b6d582c64a38371be277f9a981f91cf1')
RECOVERY_PLAN = (EVIDENCE / 's3-04-h3-calibration-recovery-plan.json',
                 '7fb0be002092c05578eb5d91d35a3449d75dbd4d7de9fc7ac5b6297b15ef67d0')
SERIES = '1132426'
LATE, TIMELY = '8955934230', '8957364447'
CLOCK_PINS = {
    LATE: '0032202ba02ee1a3233d527083c25a056dd90f79a59e9c979d80f37554bf275a',
    TIMELY: 'c5f24efc5478551202fd814dea4eddbd0d6bc2fe660d1f49a9f70f353878ee07',
}
REPLAY_PINS = {
    LATE: 'ee842058955daf1200e1f81a316dcb3566f54c4edb1e15fdcedd6b64d4e87a4c',
    TIMELY: '95021017b7090e58cf9615cfc7384b9fda24ca34cff70fe2d2d0d50b47a704be',
}


def build(archive_root, provider_root, replay_cache, direct_cache, clock_cache):
    parent, plan = (read_pinned(*pin) for pin in (PARENT, RECOVERY_PLAN))
    pins = PINS.read_bytes()
    require(parent['inputs'][PINS.name] == plan['inputs'][PINS.name] == digest(pins)
            and parent['scope'] == plan['scope'] and parent['strictEligibleMaps'] == plan['strictEligibleMaps'] == 0,
            'Calibration baseline differs')
    earlier = parent['nextArchiveCheck']
    require(earlier['seriesId'] == SERIES and earlier['essentialSourceIds'] == [LATE, TIMELY],
            'Required source set differs')
    source = json.loads(pins)['history']
    maps = index(read_pinned(archive_root / source['path'], source['sha256'])['maps'])
    targets = [maps[mid] for mid in earlier['targetMapIds']]
    prior = [maps[mid] for mid in earlier['candidateHistoryIds']]
    cutoff_at = earlier['cutoffAt']
    cutoff = micros(cutoff_at)
    require(all(row['seriesId'] == SERIES and row['isPro'] is True for row in targets)
            and cutoff == min(int(row['startedAtUs']) for row in targets)
            and all(row['seriesId'] != SERIES and row['isPro'] is True
                    and int(row['completedAtUs']) < cutoff for row in prior), 'Series cutoff differs')
    require(all(coverage(prior, target)['covered'] for target in targets), 'Previous archive coverage differs')

    version = parent['providerGameVersion']
    clocks = {mid: clock_row(maps[mid], read_pinned(clock_cache / f'stratz-{mid}.json', sha),
                             earlier=True, league=int(LEAGUE), version=version['id'])
              for mid, sha in CLOCK_PINS.items()}
    require(all(type(clocks[LATE][key]) is int and clocks[LATE][key] * 10**6 > cutoff
                for key in ('parsedDateTime', 'statsDateTime'))
            and processed_before(clocks[TIMELY], cutoff), 'History processing time differs')
    headers = replay_checks(REPLAY_PINS, replay_cache, direct_cache, maps, provider_root)
    require(all(row['serverBuild'] == BUILD and row['receiptSha256'] == REPLAY_PINS[mid]
                for mid, row in headers.items()), 'Replay evidence differs')
    reduced = [row for row in prior if row['matchId'] != LATE]
    estimates = {target['matchId']: coverage(reduced, target) for target in targets}
    require(len(prior) == 15 and len(reduced) == 14 and any(not row['covered'] for row in estimates.values()),
            'Remaining archive could still support the series')

    # These are observed H2 counts. Bracket membership and H3 feature coverage still need verification.
    missing_brackets = {league: plan['leagueInventory'][league] for league in ('20009', '19917')}
    require(all(row['completeSeriesMaps'] == 0 and row['membership'] == {'missingBracketReceipt': row['observedSeries']}
                for row in missing_brackets.values()), 'Bracket inventory differs')
    return dict(format='h3-ti-1132426-calibration-review-v1', scope=parent['scope'], seriesId=SERIES,
                cutoffAt=cutoff_at, targetMapIds=earlier['targetMapIds'], requiredSourceIds=[LATE, TIMELY],
                headers=headers, historicalClocks={mid: dict(receiptSha256=CLOCK_PINS[mid],
                                                           eligibleBeforeSeries=processed_before(row, cutoff), **row)
                                                   for mid, row in clocks.items()},
                providerGameVersion=version, candidateHistoryIdsBefore=earlier['candidateHistoryIds'],
                candidateHistoryIdsAfter=[row['matchId'] for row in reduced], remainingPotentialCoverage=estimates,
                timelyHistoryIds=[*earlier['timelyHistoryIds'], TIMELY], calibrationLeaguesMissingBracket=missing_brackets,
                targetBuildsChecked=0, verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0,
                strictEligibleMaps=0, trainingPerformed=False, deployable=False,
                inputs={PARENT[0].name: PARENT[1], RECOVERY_PLAN[0].name: RECOVERY_PLAN[1], PINS.name: digest(pins)})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('archive_root', 'provider_root', 'replay_cache', 'direct_cache', 'clock_cache'):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.provider_root, args.replay_cache, args.direct_cache,
                           args.clock_cache), indent=2, allow_nan=False))
