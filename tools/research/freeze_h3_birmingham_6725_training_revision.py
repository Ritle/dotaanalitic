"""Freeze the three Birmingham series supported by timely Premier Series history."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from freeze_h3_1065960_training_revision import canonical
from freeze_h3_1072323_training_revision import training_addition
from plan_h3_after_1072296 import REVISION
from plan_h3_after_1088795 import verify_boundaries
from review_h3_birmingham_6725_cross_event import (
    BIRMINGHAM_BRACKET, BUILD, DONORS, QUEUE, build as verify_premier,
)
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_8719282248 import ROOT
from run_h3_training_campaign import load_profile


PROOF = (
    ROOT / 'docs/evidence/s3-04-h3-birmingham-6725-cross-event-source-review.json',
    'b09fc51740c9cee84aa1e6888ca8b6e464bbd529eac94bcfde581f19e09ad71e',
)
PROFILE_POLICY = (
    ROOT / 'docs/evidence/h3-training-campaigns/birmingham-6725-1077862-recovery.json',
    '7358292a97e1de09497ae151a6accb22aa8380ce925a602c14f2f26d58768cd3',
)
PROFILE_RESULT = (
    ROOT / 'docs/evidence/s3-04-h3-birmingham-6725-1077862-recovery-campaign-result.json',
    'f06bf7b9411b1ba6729077e75d0b15c8b9471081f9b26a89452e642a52f971e7',
)


def verify_history(history, donor_id, forbidden, maps, cutoff_us):
    ids = history['historyIds']
    require(history['covered'] is True and ids.count(donor_id) == 1 and len(ids) == len(set(ids))
            and set(ids).isdisjoint(forbidden)
            and all(older in maps and int(maps[older]['completedAtUs']) < cutoff_us
                    for older in ids if older != donor_id), 'Invalid or untimely Birmingham feature history')


def build(receipt_dir):
    parent, queue = read_pinned(*REVISION), read_pinned(*QUEUE)
    proof = verify_premier(receipt_dir)
    require(canonical(proof) == canonical(read_pinned(*PROOF))
            and proof['queueSha256'] == QUEUE[1]
            and proof['trainingRevisionSha256'] == queue['trainingRevisionSha256'] == REVISION[1]
            and proof['trainingWholeSeries'] == parent['after'] == {'maps': 188, 'wholeSeries': 89}
            and parent['sourcePinsSha256'] == queue['sourcePinsSha256'] == digest(PINS.read_bytes()),
            'Parent or Premier evidence differs')
    candidates, donors = proof['targetSeries'], proof['verifiedSources']
    require(proof['trainingRevisionCandidate'] is True and set(candidates) == set(DONORS)
            and set(donors) == set(DONORS.values()) and set(donors).isdisjoint(parent['featureSourceOnly']),
            'Birmingham candidates differ from the verified review')
    external_ids = {mid for source in donors.values() for mid in source['series']['sourceMapIds']}
    external_ids.update(queue['excludedFromSharedHistory'])
    external_series = {row['series']['valveSeriesId'] for row in donors.values()}
    external_series.update(sid for binding in parent['featureSourceBindings'].values()
                           for sid in binding['nativeSourceSeriesIds'])
    external_keys = {json.dumps(['opendota', sid], separators=(',', ':')) for sid in external_series}
    sources = load_sources()
    dataset, maps = sources['h2'], index(sources['history']['maps'])
    h2 = index(dataset['rows'])
    require(external_ids.isdisjoint(h2) and all(row['seriesKey'] not in external_keys for row in h2.values()),
            'An external source map or series occurs in the frozen target cohort')
    memberships = {row['targetSeriesKey']: row['membership']['sourceMapIds'] for row in candidates.values()}
    require(len(memberships) == len(DONORS) and set(memberships).isdisjoint(parent['series']),
            'Birmingham training membership overlaps the parent')
    series = {**parent['series'], **memberships}
    totals = {'maps': sum(map(len, series.values())), 'wholeSeries': len(series)}
    require(totals == proof['possibleTrainingRevision'] == {'maps': 194, 'wholeSeries': 92},
            'Revision must add exactly three whole two-map series')
    boundaries = proof['independentBoundaries']
    policy, profile_result = read_pinned(*PROFILE_POLICY), read_pinned(*PROFILE_RESULT)
    client, profile, _ = load_profile(policy, sources)
    require(policy['build'] == client['build'] == BUILD and profile_result['policySha256'] == PROFILE_POLICY[1]
            and profile_result['archiveProfile'] == client, 'Birmingham client profile differs')
    target_ids = {mid for members in memberships.values() for mid in members}
    additions = []
    for sid, candidate in sorted(candidates.items()):
        key, donor_id = candidate['targetSeriesKey'], candidate['historySource']
        membership, cutoff_at = candidate['membership'], candidate['cutoffAt']
        cutoff_date = datetime.fromisoformat(cutoff_at)
        cutoff_us = int(cutoff_date.timestamp()) * 10**6
        covered = candidate['targetCoverage']
        members = memberships[key]
        require(key == json.dumps(['opendota', sid], separators=(',', ':'))
                and membership['valveSeriesId'] == sid and membership['status'] == 'complete_map_list'
                and membership['bestOf'] == len(members) == 2 and set(covered) == set(members)
                and donor_id == DONORS[sid] and donors[donor_id]['serverBuild'] == BUILD
                and datetime.fromisoformat(proof['clockScreen'][donor_id]['readyAt']) < cutoff_date
                and min(int(maps[mid]['startedAtUs']) for mid in members) == cutoff_us,
                'Birmingham series or its feature source differs from the verified candidate')
        require(verify_boundaries(dataset, parent, series, target_series=key, source_ids=external_ids) == boundaries,
                'Birmingham training boundaries differ from the Premier review')
        for mid in members:
            target, history = maps[mid], covered[mid]
            require(target['isPro'] is True and target['seriesId'] == sid, 'Different Birmingham target')
            verify_history(history, donor_id, (external_ids - {donor_id}) | target_ids, maps, cutoff_us)
            additions.append(training_addition(h2[mid], target, profile, history, key, cutoff_at, build=BUILD))
    bindings = {**parent['featureSourceBindings']}
    for mid, donor in sorted(donors.items()):
        bindings[mid] = {'targetSeriesKeys': sorted(row['targetSeriesKey'] for row in candidates.values()
                                                    if row['historySource'] == mid),
                         'availableAt': proof['clockScreen'][mid]['readyAt'], 'serverBuild': BUILD,
                         'reviewedSourceSeriesMaps': donor['series']['sourceMapIds'],
                         'nativeSourceSeriesIds': [donor['series']['valveSeriesId']],
                         'sourceReceiptSha256': donor['sourceReceiptSha256']}
    return dict(format='h3-development-training-membership-v1', scope='previously_exposed_train_only',
                sourcePinsSha256=parent['sourcePinsSha256'], inputs={**{
                    path.name: sha for path, sha in (REVISION, PROOF, QUEUE, PROFILE_POLICY, PROFILE_RESULT)},
                    BIRMINGHAM_BRACKET[0].name: BIRMINGHAM_BRACKET[1]},
                before=parent['after'], after=totals, series=dict(sorted(series.items())), additions=additions,
                featureSourceOnly=[*parent['featureSourceOnly'], *sorted(donors)],
                featureSourceBindings=bindings, excludedLateSource=parent['excludedLateSource'],
                independentBoundaries=boundaries, strictEligibleMaps=0, providerRequests=0,
                trainingPerformed=False, independentTestPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt_dir', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.receipt_dir), indent=2, allow_nan=False))
