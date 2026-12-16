"""Freeze the H3 development revision with 200 maps in 95 complete series."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from freeze_h3_1065960_training_revision import canonical
from freeze_h3_1072323_training_revision import training_addition
from plan_h3_after_1088795 import verify_boundaries
from plan_h3_after_birmingham_6725 import REVISION as PARENT
from review_h3_ewc_clocks import processed_before
from review_h3_final_history import QUEUE, SOURCES, build as verify_external
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_8719282248 import ROOT, utc
from run_h3_training_campaign import load_profile


EVIDENCE = ROOT / 'docs/evidence'
PROOF = (
    EVIDENCE / 's3-04-h3-final-external-history.json',
    '0e581ec3901faa365575b836097ba8f260feb21a8091c16e47333122deabc1eb',
)
PROFILE_PINS = {
    '6711': ('dreamleague28-6711-1066267',
             'c1e8682f3ca5629b0d101bbdfc510c30aada25b9f839f74ba548d31991c02760',
             'e0121be5f480015af8f0a2a18b34c8b816c54d3b14c35013d805fd795b7cee27'),
    '6714': ('dreamleague28-6714',
             '38691d3b053f67ce2d814b93f81742ff86e01e930ee208a20501d5353c460e2f',
             '30d4bc8168acc2fe566f83eaa7bff43bf4676027a277b4698cbc4b276c7ad3f7'),
    '6772': ('wallachia8-6772-recheck',
             '504379a044fc4df60664835e4e2753cc45fd17187e8f4b4540ff72cbe915cb4a',
             '1b3478de14255cf4e0792643ae884e9878763e686dd01b1506d2989c4b450805'),
}


def series_key(sid):
    return json.dumps(['opendota', sid], separators=(',', ':'))


def verify_scoped_history(history, prior, donor_id, excluded, maps, cutoff_us):
    previous = prior['historyIds']
    ids = history['historyIds']
    require(history['covered'] is True and ids == [*previous, donor_id] and len(ids) == len(set(ids))
            and set(previous).isdisjoint(excluded)
            and all(mid in maps and maps[mid]['isPro'] is True and int(maps[mid]['completedAtUs']) < cutoff_us
                    for mid in previous), 'Invalid or untimely scoped history')


def archive_profiles(sources, input_pins):
    profiles = {}
    for build, (name, policy_sha, result_sha) in PROFILE_PINS.items():
        policy_path = EVIDENCE / 'h3-training-campaigns' / f'{name}.json'
        result_path = EVIDENCE / f's3-04-h3-{name}-campaign-result.json'
        policy, result = read_pinned(policy_path, policy_sha), read_pinned(result_path, result_sha)
        client, profile, _ = load_profile(policy, sources)
        require(policy['build'] == client['build'] == build and result['policySha256'] == policy_sha
                and result['archiveProfile'] == client, 'Target build profile differs from the frozen campaign')
        profiles[build] = profile
        input_pins.update({policy_path.name: policy_sha, result_path.name: result_sha})
    return profiles


def build(receipt_dir):
    parent, queue, frozen_proof = [read_pinned(*pin) for pin in (PARENT, QUEUE, PROOF)]
    proof = verify_external(receipt_dir)
    require(canonical(proof) == canonical(frozen_proof) and proof['queueSha256'] == QUEUE[1]
            and proof['trainingRevisionSha256'] == queue['trainingRevisionSha256'] == PARENT[1]
            and proof['trainingWholeSeries'] == queue['trainingWholeSeries'] == parent['after']
            == {'maps': 194, 'wholeSeries': 92}
            and parent['sourcePinsSha256'] == queue['sourcePinsSha256'] == digest(PINS.read_bytes())
            and parent['strictEligibleMaps'] == queue['strictEligibleMaps'] == proof['strictEligibleMaps'] == 0,
            'Parent or source verification differs')
    candidates, donors = proof['targetSeries'], proof['verifiedSources']
    require(set(candidates) == SOURCES.keys() and set(donors) == {row['matchId'] for row in SOURCES.values()}
            and set(donors).isdisjoint(parent['featureSourceOnly']), 'Unexpected final series or history sources')
    memberships = {candidate['targetSeriesKey']: candidate['membership']['sourceMapIds']
                   for candidate in candidates.values()}
    require(len(memberships) == len(candidates) and memberships.keys().isdisjoint(parent['series']),
            'New series must be disjoint from the parent')
    series = {**parent['series'], **memberships}
    totals = dict(maps=sum(map(len, series.values())), wholeSeries=len(series))
    require(totals == proof['possibleTrainingRevision'] == {'maps': 200, 'wholeSeries': 95},
            'Revision must add exactly three complete two-map series')

    sources = load_sources()
    dataset, maps = sources['h2'], index(sources['history']['maps'])
    h2 = index(dataset['rows'])
    bindings = dict(parent['featureSourceBindings'])
    external_ids = {mid for donor in donors.values() for mid in donor['membership']['sourceMapIds']}
    external_ids.update(mid for binding in bindings.values() for mid in binding['reviewedSourceSeriesMaps'])
    external_ids.update(queue['excludedFromSharedHistory'])
    external_keys = {series_key(donor['membership']['valveSeriesId']) for donor in donors.values()}
    external_keys.update(series_key(sid) for binding in bindings.values() for sid in binding['nativeSourceSeriesIds'])
    require(external_ids.isdisjoint(h2) and all(row['seriesKey'] not in external_keys for row in h2.values()),
            'A source series overlaps the frozen target cohort')
    input_pins = {path.name: sha for path, sha in (PARENT, QUEUE, PROOF)}
    profiles = archive_profiles(sources, input_pins)
    prior = {row['seriesId']: row for row in queue['exact']['partlyCovered']}
    target_ids = {mid for members in memberships.values() for mid in members}
    # Unbound archive maps marked as feature-only may still supply eligible past history.
    excluded = external_ids | target_ids | set(parent['excludedLateSource'])
    boundaries = proof['independentBoundaries']
    additions = []
    for sid, candidate in sorted(candidates.items()):
        key, donor_id = candidate['targetSeriesKey'], candidate['historySource']
        membership, covered = candidate['membership'], candidate['targetCoverage']
        members, old = memberships[key], prior[sid]
        cutoff_at = candidate['cutoffAt']
        cutoff_us = int(datetime.fromisoformat(cutoff_at).timestamp()) * 10**6
        donor = donors[donor_id]
        server_build = proof['series'][sid]['serverBuild']
        processing = donor['processing']
        require(key == series_key(sid) and membership['valveSeriesId'] == sid
                and membership['status'] == 'complete_map_list' and membership['bestOf'] in (2, 3) and len(members) == 2
                and members == old['targetIds'] and set(covered) == set(members)
                and cutoff_us == int(old['cutoffAtUs']) == min(int(maps[mid]['startedAtUs']) for mid in members)
                and donor_id == SOURCES[sid]['matchId'] and donor['use'] == 'history_features'
                and server_build == old['build'] == donor['serverBuild']
                and processed_before(processing, cutoff_us)
                and processing['readyAt'] == utc(max(processing['parsedDateTime'], processing['statsDateTime'])),
                'Series membership, build or source cutoff differs from the verified candidate')
        require(verify_boundaries(dataset, parent, series, target_series=key, source_ids=external_ids) == boundaries,
                'Training boundaries differ from the source review')
        for mid, previous in zip(members, old['allVerifiedLeagues'], strict=True):
            target, history = maps[mid], covered[mid]
            require(target['isPro'] is True and target['seriesId'] == sid, 'Different professional target')
            verify_scoped_history(history, previous, donor_id, excluded, maps, cutoff_us)
            additions.append(training_addition(h2[mid], target, profiles[server_build], history, key, cutoff_at,
                                               build=server_build))
        bindings[donor_id] = dict(targetSeriesKeys=[key], availableAt=processing['readyAt'], serverBuild=server_build,
                                  reviewedSourceSeriesMaps=donor['membership']['sourceMapIds'],
                                  nativeSourceSeriesIds=[donor['membership']['valveSeriesId']],
                                  sourceReceiptSha256=donor['receiptSha256'])

    return dict(format='h3-development-training-membership-v1', scope='previously_exposed_train_only',
                sourcePinsSha256=parent['sourcePinsSha256'], inputs=input_pins,
                before=parent['after'], after=totals, series=dict(sorted(series.items())), additions=additions,
                featureSourceOnly=[*parent['featureSourceOnly'], *sorted(donors)], featureSourceBindings=bindings,
                excludedLateSource=parent['excludedLateSource'], independentBoundaries=boundaries,
                strictEligibleMaps=0, providerRequests=0, trainingPerformed=False,
                independentTestPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt_dir', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.receipt_dir), indent=2, allow_nan=False))
