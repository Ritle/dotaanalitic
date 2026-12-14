"""Rank missing build profiles against the confirmed H3 development corpus."""

import argparse
from collections import defaultdict
import json
from pathlib import Path

from audit_h3_expansion import exact_profiles
from plan_h3_series_requests import EVENTS
from plan_h3_training_follow_up import LAST, REPORT_AFTER_951274, profile_search_intervals, rank
from prepare_h3_training_collection import collection_context
from review_h3_late_pilot_builds import read_pinned, require, save


QUEUE = (REPORT_AFTER_951274, 'cb265b1a60875bf11810c6c9cf28604f4b4d714139b25f5ea7aa6c4d74bfe527')
REPORT = Path('docs/evidence/s3-04-h3-training-profile-gaps-after-951274.json')
REQUESTS = ('headerIds', 'possibleClockIds', 'missingLocatorIds')


def build_summary(gaps):
    grouped = defaultdict(list)
    for gap in gaps:
        grouped[gap['buildHypothesis']].append(gap)
    result = []
    for build, series in grouped.items():
        potential = [row for row in series if len(row['potentialCoveredMaps']) == len(row['pending'])]
        trials = [row for row in potential if row['trial'] is not None]
        requests = {field: sorted({mid for row in trials for mid in row['trial'][field]}) for field in REQUESTS}
        result.append(dict(build=build, missingProfileSeries=len(series), potentialWholeSeries=len(potential),
                           wholeSeriesWithinBudget=len(trials), possibleAdditionalMaps=sum(len(row['pending'])
                                                                                          for row in trials),
                           verifiedBuildSeries=sum(all(row['observedTargetBuilds'].values()) for row in trials),
                           trialSeries=[row['seriesId'] for row in trials], requests=requests,
                           sourceChecks=sum(map(len, requests.values()))))
    return sorted(result, key=lambda row: (-row['wholeSeriesWithinBudget'], -row['potentialWholeSeries'],
                                            -row['verifiedBuildSeries'], -row['possibleAdditionalMaps'],
                                            row['sourceChecks'], int(row['build'])))


def audit(archive_root):
    queue = read_pinned(*QUEUE)
    state, builds, clocks, profiles, checked, rows, baseline, _ = collection_context('951274')
    coverage_before = {key: baseline[key] for key in ('maps', 'wholeSeries')}
    require(queue['sourcePinsSha256'] == state['sourcePinsSha256']
            and queue['window'] == 'train' and queue['scope'] == 'exposed_development_only'
            and queue['trainingWholeSeries'] == coverage_before
            and queue['strictEligibleMaps'] == checked['strictEligibleMaps'], 'Closed training queue differs')
    sources = state['sources']
    names = {hero['name']: hero['id'] for key, table in sources.items()
             if key.startswith('cat-') for hero in table.values()}
    profiles = {**exact_profiles(sources, names), **profiles}
    intervals = profile_search_intervals(sources, read_pinned(*LAST))
    gaps = []
    total, excluded, candidates = rank(state, rows, builds, clocks, profiles, intervals,
                                       read_pinned(*EVENTS), archive_root, profile_gaps=gaps)
    require(total == queue['observedSeries'] and excluded == queue['excluded']
            and candidates == queue['rankedSeries'] and len(gaps) == excluded['missingClientProfile'],
            'Profile audit and closed queue differ')
    builds_ranked = build_summary(gaps)
    first = next((row for row in builds_ranked if row['wholeSeriesWithinBudget']), None)
    return dict(format='h3-training-profile-gaps-v1', scope=queue['scope'], window=queue['window'],
                sourcePinsSha256=state['sourcePinsSha256'], closedQueueSha256=QUEUE[1],
                observedSeries=total, missingProfileSeries=len(gaps),
                potentialWholeSeries=sum(row['potentialWholeSeries'] for row in builds_ranked),
                wholeSeriesWithinBudget=sum(row['wholeSeriesWithinBudget'] for row in builds_ranked),
                maxSupplementalMaps=queue['maxSupplementalMaps'], buildRanking=builds_ranked,
                firstBuild=first, series=gaps, trainingWholeSeries=coverage_before,
                strictEligibleMaps=checked['strictEligibleMaps'], providerRequests=0,
                trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = audit(args.archive_root)
    if args.mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published profile audit differs')
    print(json.dumps({key: result[key] for key in ('missingProfileSeries', 'potentialWholeSeries',
                                                  'wholeSeriesWithinBudget', 'firstBuild')}))
