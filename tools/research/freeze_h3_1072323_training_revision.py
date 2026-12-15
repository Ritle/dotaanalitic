"""Freeze the three Wallachia 7 training targets supported by the verified EPL map."""
import argparse
from datetime import datetime
import json
from math import isfinite
from pathlib import Path

from audit_h3_expansion import PINS, differences, digest, index, load_sources
from freeze_h3_1065960_training_revision import BASE_FEATURES, canonical
from plan_h3_after_1088795 import verify_boundaries
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned, require
from review_h3_wallachia7_6719 import BUILD, CACHE, DOTABUFF, FILES, TRACKER
from review_h3_wallachia7_8719282248 import BRACKET_SHA, LEAGUE, QUEUE, ROOT, TARGETS, TARGET_SERIES
from review_h3_wallachia7_cross_event_6719 import CUTOFF, DONOR, EPL_MAPS, build as verify_cross_event


PARENT = (
    ROOT / 'docs/evidence/s3-04-h3-wallachia8-1088795-training-revision.json',
    '231eab8162a4a9cc40566e448d38c8876b5c00549ec08671582be037029ebd98',
)
PROOF = (
    ROOT / 'docs/evidence/s3-04-h3-wallachia7-6719-cross-event-history.json',
    'e15f28b79698aa985420c4acb68143d391b485cddc09c2b78965a4396ff55933',
)
SERIES_KEY = json.dumps(['opendota', TARGET_SERIES], separators=(',', ':'))


def training_addition(h2, target, profile, history, series_key, cutoff_at, *, build=BUILD):
    side, features = h2['teamASide'], h2['inputs']
    require(side in ('radiant', 'dire') and set(features) == set(BASE_FEATURES)
            and all(isfinite(x) for x in features.values()), 'Invalid target H2 features')
    draft = [[row['heroId'] for row in target['players'] if (row['slot'] >= 128) == dire]
             for dire in (side == 'dire', side == 'radiant')]
    values = differences(profile, draft)
    require(values is not None, 'Incomplete build profile')
    speed, attack_range = values
    return dict(matchId=target['matchId'], seriesKey=series_key, startedAt=h2['startedAt'],
                featureHistoryCutoffAt=cutoff_at, serverBuild=build, teamASide=side,
                h2Inputs=features, historyCoverage=history,
                profileInputs={'moveSpeedDeltaPer10': speed / 10, 'attackRangeDeltaPer100': attack_range / 100})


def build(archive_root, target_bracket):
    parent = read_pinned(*PARENT)
    queue = read_pinned(*QUEUE)
    proof = verify_cross_event(archive_root)
    require(canonical(proof) == canonical(read_pinned(*PROOF))
            and proof['queueSha256'] == QUEUE[1]
            and proof['trainingWholeSeries'] == parent['after'] == {'maps': 183, 'wholeSeries': 87}
            and queue['trainingRevisionSha256'] == PARENT[1]
            and parent['sourcePinsSha256'] == queue['sourcePinsSha256'] == digest(PINS.read_bytes()),
            'Parent or cross-event evidence differs')
    require(proof['trainingRevisionCandidate'] is True and proof['targetSeriesId'] == TARGET_SERIES
            and set(proof['draftCoverage']) == set(TARGETS) and SERIES_KEY not in parent['series'],
            'Target series is not a new whole-series candidate')
    donor = proof['verifiedSources'][DONOR]
    source = proof['eplSeries']
    available = datetime.fromisoformat(donor['readyAt'])
    require(source['mapIds'] == list(EPL_MAPS) and source['sameFiveAccountsPerTeam'] is True
            and donor['serverBuild'] == BUILD and donor['timely'] is True and available.timestamp() < CUTOFF,
            'EPL map identity or timing differs')
    archive = read_pinned(target_bracket, BRACKET_SHA)
    membership = source_membership(archive, set(TARGETS), TARGET_SERIES, check_score=True)
    require(archive['info']['league_id'] == LEAGUE and membership['status'] == 'complete_map_list'
            and membership['sourceMapIds'] == list(TARGETS), 'Wallachia series is incomplete')
    sources = load_sources()
    dataset, maps = sources['h2'], index(sources['history']['maps'])
    h2 = index(dataset['rows'])
    external_series_keys = {json.dumps(['opendota', sid], separators=(',', ':')) for sid in source['nativeSeriesIds']}
    require(set(EPL_MAPS).isdisjoint(h2) and all(row['seriesKey'] not in external_series_keys for row in h2.values()),
            'An EPL map or its series identifier is present in the frozen target cohort')
    series = {**parent['series'], SERIES_KEY: membership['sourceMapIds']}
    boundaries = verify_boundaries(dataset, parent, series, target_series=SERIES_KEY, source_ids=EPL_MAPS)
    _, profile = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                       tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(min(int(maps[mid]['startedAtUs']) for mid in TARGETS) == CUTOFF * 10**6, 'Wallachia cutoff differs')
    additions = []
    for mid in TARGETS:
        target = maps[mid]
        history = proof['draftCoverage'][mid]['withEplHistory']
        ids = history['historyIds']
        require(target['isPro'] is True and target['seriesId'] == TARGET_SERIES
                and history['covered'] is True and ids.count(DONOR) == 1 and len(ids) == len(set(ids))
                and set(ids).isdisjoint((*TARGETS, EPL_MAPS[0])), 'Invalid target history')
        additions.append(training_addition(h2[mid], target, profile, history, SERIES_KEY, proof['window'][1]))
    totals = {'maps': sum(map(len, series.values())), 'wholeSeries': len(series)}
    require(totals == {'maps': 186, 'wholeSeries': 88}, 'Revision must add exactly one whole three-map series')
    binding = {'targetSeriesKey': SERIES_KEY, 'availableAt': donor['readyAt'], 'serverBuild': BUILD,
               'reviewedSourceSeriesMaps': source['mapIds'], 'nativeSourceSeriesIds': source['nativeSeriesIds'],
               'sourceReceiptSha256': donor['opendotaSha256']}
    return dict(format='h3-development-training-membership-v1', scope='previously_exposed_train_only',
                sourcePinsSha256=parent['sourcePinsSha256'], inputs={**{
                    path.name: sha for path, sha in (PARENT, PROOF, QUEUE)}, target_bracket.name: BRACKET_SHA},
                before=parent['after'], after=totals, series=dict(sorted(series.items())), additions=additions,
                featureSourceOnly=[*parent['featureSourceOnly'], DONOR], featureSourceBindings={DONOR: binding},
                excludedLateSource=parent['excludedLateSource'], independentBoundaries=boundaries,
                strictEligibleMaps=0, providerRequests=0, trainingPerformed=False,
                independentTestPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    parser.add_argument('target_bracket', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root, args.target_bracket), indent=2, allow_nan=False))
