"""Verify the frozen choice of BLAST SLAM VI series 1061873 before collection."""

import json
from pathlib import Path

from audit_h3_expansion import differences, index, inspect_history
from collect_h3_replay_batch import COLLECTION_FORMAT, FROZEN_LOCATORS, verified_donor
from plan_h3_series_requests import EVENTS, request_set
from plan_h3_training_follow_up import BLAST_6697, REPORT, training_follow_up_context
from review_h3_birmingham_6725_follow_up import TRAINING_VERSIONS
from review_h3_blast6_6694 import verify_locator
from review_h3_blast6_6697 import BUILD, LEAGUE
from review_h3_dreamleague25_profiles import archive_time
from review_h3_ewc_clocks import coverage
from review_h3_late_pilot_builds import read_pinned, require


SERIES = '1061873'
QUEUE = (REPORT, 'c14f1ef076a07975490e82928f65c548c1b68308c8a0e31bcfaa613ad3210692')


def prepare_blast6(series_id):
    require(series_id == SERIES, 'Series is absent from the pinned BLAST training request plan')
    queue, client_report, catalogue = (read_pinned(*pin) for pin in (QUEUE, BLAST_6697, EVENTS))
    state, builds, clocks, profiles, audit, rows, baseline, _, pins = training_follow_up_context()
    trial = queue['firstTrial']
    require(queue['sourcePinsSha256'] == state['sourcePinsSha256']
            and queue['scope'] == 'exposed_development_only' and queue['window'] == 'train'
            and queue['trainingWholeSeries'] == {key: baseline[key] for key in ('maps', 'wholeSeries')}
            and queue['strictEligibleMaps'] == audit['strictEligibleMaps']
            and trial['seriesId'] == series_id and trial['providerLeagueId'] == LEAGUE
            and trial['buildHypothesis'] == BUILD and not trial['missingLocatorIds'], 'Frozen BLAST plan differs')

    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    event, = [event for event in catalogue['events'] if event['providerLeagueId'] == LEAGUE]
    key = json.dumps(['opendota', series_id], separators=(',', ':'))
    membership = state['membership'][key]
    targets = trial['targets']
    pending = trial['pending']
    require(membership['status'] == 'complete_map_list' and membership['valveSeriesId'] == series_id
            and membership['bestOf'] == trial['bestOf'] == 1 and len(targets) == 1
            and set(membership['sourceMapIds']) == set(targets) == set(pending)
            and all(rows[mid]['window'] == 'train' and rows[mid]['series'] == key and not rows[mid]['complete']
                    and builds.get(mid) == trial['observedTargetBuilds'][mid] == BUILD for mid in targets),
            'Unexpected whole target series')
    target, = [maps[mid] for mid in targets]
    known, candidates = trial['confirmedEarlyIds'], trial['candidateEarlyIds']
    donors = sorted(set(known) | set(candidates))
    client = client_report['client']
    archive_at = archive_time(max(client['steamTrackingCommitAt'], client['dotabuffCommitAt']))
    require(client_report['sourcePinsSha256'] == state['sourcePinsSha256'] and client['build'] == BUILD
            and target['startedAtUs'] == trial['earliestTargetAtUs']
            and all(meta[mid]['leagueId'] == event['leagueId'] and maps[mid]['isPro'] is True
                    and archive_at < int(maps[mid]['startedAtUs']) for mid in [*targets, *donors])
            and all(verified_donor(state['membership'], maps[mid], series_id) for mid in donors)
            and all(builds.get(mid) == BUILD for mid in known)
            and all(builds.get(mid, BUILD) == BUILD and mid not in clocks for mid in candidates),
            'Unexpected BLAST donor or archive date')
    timely, possible = inspect_history(target, [maps[mid] for mid in donors], clocks)
    profile = profiles[BUILD]
    sides = [[player['heroId'] for player in target['players'] if (player['slot'] >= 128) == dire]
             for dire in (False, True)]
    require({row['matchId'] for row in timely} == set(known)
            and {row['matchId'] for row in possible} == set(donors)
            and coverage(possible, target)['covered'] and differences(profile, sides) is not None,
            'Frozen history cannot cover the target draft')

    headers, possible_clocks = trial['headerIds'], trial['possibleClockIds']
    require(request_set(pending, donors, builds, clocks)
            == {('header', mid) for mid in headers} | {('clock', mid) for mid in possible_clocks},
            'Frozen request budget differs')
    locators = {mid: maps[mid]['receiptSha256'] for mid in headers}
    for mid, fingerprint in locators.items():
        payload = read_pinned(FROZEN_LOCATORS / f'opendota-{mid}.json', fingerprint)
        verify_locator(maps[mid], payload, league=LEAGUE)
    group = dict(targets=targets, pending=pending, historyToVerify={target['matchId']: candidates},
                 verifiedHistory={target['matchId']: known})
    plan = dict(format=COLLECTION_FORMAT, inputs={Path(path).as_posix(): checksum
                                                 for path, checksum in (*pins, QUEUE, BLAST_6697, EVENTS)},
                sourcePinsSha256=state['sourcePinsSha256'], window='train', leagueId=LEAGUE,
                seriesId=series_id, build=BUILD, providerGameVersionId=TRAINING_VERSIONS[LEAGUE][BUILD],
                group=group, donors=donors, headerIds=headers, possibleClockIds=possible_clocks,
                frozenLocators=locators)
    return plan, maps, builds, clocks, profile
