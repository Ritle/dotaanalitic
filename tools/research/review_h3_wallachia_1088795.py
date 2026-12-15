"""Verify the additional Wallachia 8 history for all three maps of 1088795."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path

from audit_h3_expansion import differences, index, inspect_history
from collect_h3_replay_batch import verified_donor
from plan_h3_after_1065960 import REVISION
from review_h3_birmingham_1078322 import add_observations
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague_1065960_cross_event import CAMPAIGN, CHECKPOINT, ROOT
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from run_h3_training_campaign import load_campaign


QUEUE = (
    ROOT / 'docs/evidence/s3-04-h3-training-follow-up-after-1065960.json',
    'b3f0edfde796b7f3b977ae19f42d3914dcbe55e13d7968c07487e0c614b6c837',
)
SERIES = '1088795'
TARGETS = ('8779372774', '8779478244', '8779581832')
DONOR = '8776094912'
DONOR_SERIES = '1087648'
DONOR_SERIES_MAPS = {'8775954955', '8776009613', DONOR}
LEAGUE = 19543
BUILD = '6772'
VALVE_SHA = '89e9b239e4d846e0a664be99bb469b8272027bc2d5f9ba93190954381e805d56'
LOCATOR_SHA = '41050afc9ed026303c236d2759265b9efe67035a3681b95111d66b0c3e7e6c3e'
REPLAY_SHA = '2e90babfb4cc3538866607968b5dbd02203dabd7649667e2034d50edbed8faa5'
CLOCK_SHA = 'be1efcdf1d1f7e83ae5b1ecd0c460fe7d9f795a6751587560f4af96f18c52fc0'


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def build(receipts, valve_archive, locator):
    prior = read_pinned(*QUEUE)
    revision = read_pinned(*REVISION)
    context = load_campaign(CAMPAIGN)
    state, maps = context['state'], context['maps']
    require(prior['sourcePinsSha256'] == revision['sourcePinsSha256'] == state['sourcePinsSha256']
            and prior['trainingWholeSeries'] == revision['after'] == {'maps': 180, 'wholeSeries': 86},
            'Training revision differs')
    queued, = [row for row in prior['exact']['partlyCovered'] if row['seriesId'] == SERIES]
    require(queued['targetIds'] == list(TARGETS) and queued['build'] == BUILD, 'Queued targets differ')
    native = read_pinned(valve_archive, VALVE_SHA)
    require(native['info']['league_id'] == LEAGUE, 'Wrong league')
    target_membership = source_membership(native, set(TARGETS), SERIES, check_score=True)
    donor_membership = source_membership(native, DONOR_SERIES_MAPS, DONOR_SERIES, check_score=True)
    require(target_membership['status'] == donor_membership['status'] == 'complete_map_list',
            'Missing verified whole series')
    key = json.dumps(['opendota', SERIES], separators=(',', ':'))
    h2 = index(context['sources']['h2']['rows'])
    require(target_membership == state['membership'][key] and key not in revision['series']
            and all(h2[mid]['seriesKey'] == key and h2[mid]['nominalWindow'] == 'train'
                    and h2[mid]['pairedEligible'] is True and maps[mid]['isPro'] is True for mid in TARGETS)
            and {mid for mid, row in h2.items() if row['seriesKey'] == key} == set(TARGETS),
            'Series is already enrolled, split or outside training')
    target_maps = [maps[mid] for mid in TARGETS]
    cutoff = min(int(row['startedAtUs']) for row in target_maps)
    require(cutoff == int(queued['cutoffAtUs']) == int(target_maps[0]['startedAtUs']), 'Wrong history cutoff')
    donor = maps[DONOR]
    require(donor['isPro'] is True and donor['seriesId'] == DONOR_SERIES and donor['receiptSha256'] == LOCATOR_SHA
            and all(DONOR not in ids for ids in revision['series'].values()), 'History-only map identity differs')
    url = verify_locator(donor, read_pinned(locator, LOCATOR_SHA), league=str(LEAGUE))
    replay = read_pinned(receipts / f'replay-{DONOR}.json', REPLAY_SHA)
    header = captured_header(DONOR, donor, replay)
    require(header['url'] == url and header['serverBuild'] == BUILD, 'Donor replay differs')
    clock = clock_row(donor, read_pinned(receipts / f'stratz-{DONOR}.json', CLOCK_SHA), True,
                      league=LEAGUE, version=186)
    require(processed_before(clock, cutoff), 'History became available after the cutoff')
    record, = read_pinned(*CHECKPOINT)['rounds']
    builds, clocks = context['builds'].copy(), context['clocks'].copy()
    add_observations(record, builds, clocks)
    add_observations({'headers': {}, 'historicalClocks': {DONOR: clock}}, builds, clocks)
    profile = context['profiles'][BUILD]
    results = []
    for target, old in zip(target_maps, queued['sameLeague'], strict=True):
        mid = target['matchId']
        prior_ids = old['historyIds']
        require(builds.get(mid) == BUILD and len(prior_ids) == len(set(prior_ids))
                and set(prior_ids).isdisjoint((*TARGETS, DONOR))
                and all(builds.get(donor_id) == BUILD and verified_donor(state['membership'], maps[donor_id], SERIES)
                        for donor_id in prior_ids), 'Previous history identity differs')
        previous = [maps[donor_id] for donor_id in prior_ids]
        eligible, _ = inspect_history(target_maps[0], [*previous, donor], clocks)
        require([row['matchId'] for row in eligible] == [*prior_ids, DONOR]
                and coverage(previous, target) == old, 'Previous history or availability does not replay')
        new = coverage(eligible, target)
        draft = [[p['heroId'] for p in target['players'] if (p['slot'] >= 128) == dire] for dire in (False, True)]
        values = differences(profile, draft)
        require(new['covered'] and values is not None, 'Three-map coverage incomplete')
        results.append({'matchId': mid, 'before': old, 'after': new, 'profileRadiantMinusDire': values})
    ready_at = max(clock['parsedDateTime'], clock['statsDateTime'])
    return {'format': 'h3-wallachia8-1088795-source-review-v1', 'scope': 'previously_exposed_train_only',
            'inputs': {path.name: sha for path, sha in (QUEUE, REVISION, CHECKPOINT)},
            'sourcePinsSha256': prior['sourcePinsSha256'], 'targetSeriesId': SERIES,
            'firstMapCutoffAt': utc(cutoff // 10**6), 'targetMembership': target_membership, 'targets': results,
            'source': {'matchId': DONOR, 'use': 'history_features', 'membership': donor_membership, 'build': BUILD,
                       'parsedAt': utc(clock['parsedDateTime']), 'statsAt': utc(clock['statsDateTime']),
                       'receiptFetchedAt': clock['fetchedAt'], 'leadSeconds': cutoff // 10**6 - ready_at,
                       'bracketSha256': VALVE_SHA, 'locatorSha256': LOCATOR_SHA, 'replaySha256': REPLAY_SHA,
                       'clockSha256': CLOCK_SHA},
            'eligibleForTrainingRevision': True, 'trainingWholeSeries': revision['after'],
            'strictEligibleMaps': 0, 'deployable': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipts', type=Path)
    parser.add_argument('valve_archive', type=Path)
    parser.add_argument('locator', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.receipts, args.valve_archive, args.locator), indent=2, allow_nan=False))
