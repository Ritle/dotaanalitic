"""Freeze both Wallachia 7 training targets supported by the verified CCT map."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from freeze_h3_1065960_training_revision import canonical
from freeze_h3_1072323_training_revision import training_addition
from plan_h3_after_1072323 import FOLLOW_UP_SERIES, REVISION
from plan_h3_after_1088795 import verify_boundaries
from review_h3_cct_1072296 import QUEUE, build as verify_cct
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_6719 import BUILD, CACHE, DOTABUFF, FILES, TRACKER
from review_h3_wallachia7_8719282248 import BRACKET_SHA, ROOT


PROOF = (
    ROOT / 'docs/evidence/s3-04-h3-wallachia7-cct-1072296-source-review.json',
    '8b4d405c62de48507754dfefb3d3bac5a2a26333bc3cfe302f5d14f209ba7974',
)
DONOR = '8719745157'
TARGETS = ('8721082163', '8721178344')
SERIES_KEY = json.dumps(['opendota', FOLLOW_UP_SERIES], separators=(',', ':'))


def build(archive_root, target_bracket, receipt_dir):
    parent, queue = read_pinned(*REVISION), read_pinned(*QUEUE)
    proof = verify_cct(archive_root, target_bracket, receipt_dir)
    require(canonical(proof) == canonical(read_pinned(*PROOF))
            and proof['queueSha256'] == QUEUE[1]
            and proof['trainingRevisionSha256'] == queue['trainingRevisionSha256'] == REVISION[1]
            and proof['trainingWholeSeries'] == parent['after'] == {'maps': 186, 'wholeSeries': 88}
            and parent['sourcePinsSha256'] == queue['sourcePinsSha256'] == digest(PINS.read_bytes()),
            'Parent or CCT evidence differs')
    donor = proof['sources'][DONOR]
    membership = proof['targetMembership']
    cutoff_at = proof['cutoffAt']
    cutoff_us = int(datetime.fromisoformat(cutoff_at).timestamp()) * 10**6
    require(proof['trainingRevisionCandidate'] is True and proof['targetSeriesId'] == FOLLOW_UP_SERIES
            and membership['status'] == 'complete_map_list' and membership['sourceMapIds'] == list(TARGETS)
            and proof['preferredHistorySource'] == DONOR and set(donor['targetCoverage']) == set(TARGETS)
            and donor['serverBuild'] == BUILD
            and datetime.fromisoformat(donor['readyAt']) < datetime.fromisoformat(cutoff_at)
            and SERIES_KEY not in parent['series'] and DONOR not in parent['featureSourceOnly'],
            'Wallachia or CCT source differs from the verified candidate')
    bindings = parent['featureSourceBindings']
    cct_memberships = [row['series'] for row in proof['sources'].values()]
    source_ids = {mid for source in cct_memberships for mid in source['sourceMapIds']}
    external_ids = source_ids | {mid for binding in bindings.values() for mid in binding['reviewedSourceSeriesMaps']}
    external_series = {source['valveSeriesId'] for source in cct_memberships}
    external_series.update(sid for binding in bindings.values() for sid in binding['nativeSourceSeriesIds'])
    external_keys = {json.dumps(['opendota', sid], separators=(',', ':')) for sid in external_series}
    sources = load_sources()
    dataset, maps = sources['h2'], index(sources['history']['maps'])
    h2 = index(dataset['rows'])
    require(external_ids.isdisjoint(h2) and all(row['seriesKey'] not in external_keys for row in h2.values()),
            'An external source map or series occurs in the frozen target cohort')
    series = {**parent['series'], SERIES_KEY: list(TARGETS)}
    boundaries = verify_boundaries(dataset, parent, series, target_series=SERIES_KEY, source_ids=external_ids)
    require(boundaries == proof['independentBoundaries'], 'Frozen training boundaries differ from the CCT review')
    _, profile = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                       tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(min(int(maps[mid]['startedAtUs']) for mid in TARGETS) == cutoff_us, 'Wallachia cutoff differs')
    additions = []
    for mid in TARGETS:
        target = maps[mid]
        history = donor['targetCoverage'][mid]
        ids = history['historyIds']
        require(target['isPro'] is True and target['seriesId'] == FOLLOW_UP_SERIES
                and history['covered'] is True and ids.count(DONOR) == 1 and len(ids) == len(set(ids))
                and set(ids).isdisjoint((external_ids - {DONOR}) | set(TARGETS))
                and all(int(maps[older]['completedAtUs']) < cutoff_us for older in ids if older != DONOR),
                'Invalid or untimely Wallachia feature history')
        additions.append(training_addition(h2[mid], target, profile, history, SERIES_KEY, cutoff_at))
    totals = {'maps': sum(map(len, series.values())), 'wholeSeries': len(series)}
    require(totals == proof['possibleTrainingRevision'] == {'maps': 188, 'wholeSeries': 89},
            'Revision must add exactly one whole two-map series')
    binding = {'targetSeriesKey': SERIES_KEY, 'availableAt': donor['readyAt'], 'serverBuild': BUILD,
               'reviewedSourceSeriesMaps': donor['series']['sourceMapIds'],
               'nativeSourceSeriesIds': [donor['series']['valveSeriesId']],
               'sourceReceiptSha256': proof['receiptsSha256'][f'od-{DONOR}.json']}
    return dict(format='h3-development-training-membership-v1', scope='previously_exposed_train_only',
                sourcePinsSha256=parent['sourcePinsSha256'], inputs={**{
                    path.name: sha for path, sha in (REVISION, PROOF, QUEUE)}, target_bracket.name: BRACKET_SHA},
                before=parent['after'], after=totals, series=dict(sorted(series.items())), additions=additions,
                featureSourceOnly=[*parent['featureSourceOnly'], DONOR],
                featureSourceBindings={**bindings, DONOR: binding}, excludedLateSource=parent['excludedLateSource'],
                independentBoundaries=boundaries, strictEligibleMaps=0, providerRequests=0,
                trainingPerformed=False, independentTestPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    parser.add_argument('target_bracket', type=Path)
    parser.add_argument('receipt_dir', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.target_bracket, args.receipt_dir), indent=2, allow_nan=False))
