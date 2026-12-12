"""Verify the Wallachia 7 build 6719 profile and recalculate full-series coverage."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_receipt_recovery import recovery_state
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague_6791 import historical_pool, read_archived_profile
from review_h3_dreamleague_two_series import changed_coverage
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7 import BLAST_6697, BRACKETS, LEAGUE, build_baseline
from review_h3_wallachia7 import REPORT as HEADERS_PATH
from review_h3_wallachia8_6774 import conditional_supplements


BUILD = '6719'
CACHE = Path('.tools/h3-wallachia7-6719')
REPORT = Path('docs/evidence/s3-04-h3-wallachia7-6719.json')
HEADERS = (HEADERS_PATH, '1a9a05ded1103a7b1be15a20d0a9a0dbf8e365cc8299e5346752f68b5a21fe02')
TRACKER = '242679dee13c7cc93709873a8729c28796b2e9b5'
DOTABUFF = 'bded0ecc0d8dbea850fd6f47afe58e543d4f0d24'
FILES = {
    'tracker-commits.json': '6edd3781bdf8ec7bb828c0a16a81a175e593edd73236173bc92b317b66084ab7',
    'dotabuff-commits.json': 'f23ff1d1d2692519a5ef5e3b1e50bf5a1bcd9a9f66ff40eec32765f7fac830a5',
    'steam.inf': '20d26d04021edaf6839607da32f81b053b87452a19ff1eb791df6b48079b6a35',
    'pak01_dir.txt': '101604d0e412aea8e116a6395b8b8628a14cc4b917121e143c747b1a48de6ccd',
    'npc_heroes.txt': '2cdaa0a34b39d05be14b0dd1c2f4a84cce6e56185f2045d33b77a14b07bfdd53',
}


def review():
    previous = read_pinned(*HEADERS)
    state = recovery_state(Path('.tools'))
    require(state['sourcePinsSha256'] == previous['sourcePinsSha256'], 'H3 corpus changed')
    sources = state['sources']
    maps = index(sources['history']['maps'])
    meta = index(sources['meta'])
    builds, clocks, prior_profiles = build_baseline(state, read_pinned(*BLAST_6697))
    add_observations(previous, builds, clocks)
    first, before = audit_rows(sources, builds, clocks, verified_client_profiles=prior_profiles)
    baseline = training_whole_series(state, before)
    require(baseline == previous['trainingWholeSeries']['after'] and
            {w: row['complete'] for w, row in first['windows'].items()}
            == {w: row['after'] for w, row in previous['windows'].items()}, 'Coverage baseline differs')

    client, profile = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                            tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    profiles = {**prior_profiles, BUILD: profile}
    require(BUILD not in prior_profiles, 'Build profile already present')
    current, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')

    pool = historical_pool(maps, builds, build=BUILD)
    cutoff = int(datetime.fromisoformat(client['steamTrackingCommitAt']).timestamp()) * 10**6
    groups = []
    for group in previous['targetSeries']:
        if any(row['serverBuild'] != BUILD for row in group['targets']):
            continue
        key = group['seriesKey']
        mids = {row['matchId'] for row in group['targets']}
        membership = source_membership(archive, mids, json.loads(key)[1], check_score=True)
        require(membership == group['valveMembership'] and membership['status'] == 'complete_map_list',
                'BO3 membership changed')
        targets = []
        for mid in sorted(mids):
            row = after[mid]
            require(row['build'] == BUILD and row['client'] is not None and row['series'] == key
                    and row['window'] == 'train', 'Target or client profile differs')
            _, possible = inspect_history(maps[mid], pool, clocks)
            dated = [m for m in possible if int(m['startedAtUs']) >= cutoff and m['matchId'] not in builds
                     and meta[m['matchId']]['leagueId'] == meta[mid]['leagueId']]
            timely = [maps[candidate] for candidate in row['timely']]
            supplements = conditional_supplements(maps[mid], timely, dated)
            targets.append(dict(matchId=mid, build=row['build'], clientTeamADelta=row['client'],
                                contextCovered=row['context'], timelyHistoryIds=row['timely'], complete=row['complete'],
                                candidateSupplementsAfterArchiveCommit=supplements))
        groups.append(dict(seriesKey=key, valveMembership=membership, targets=targets,
                           complete=all(row['complete'] for row in targets)))

    gained = changed_coverage(before, after)
    planned = {row['matchId'] for group in groups for row in group['targets'] if row['complete']}
    additional, = set(gained) - planned
    require(sum(len(g['targets']) for g in groups) == 5 and planned == {'8722308255', '8722413679', '8722703843'}
            and additional == '8722041512', 'Recheck the coverage delta')
    extra = after[additional]
    series_id = maps[additional]['seriesId']
    members = {m['matchId'] for m in maps.values() if m['seriesId'] == series_id}
    extra_membership = source_membership(archive, members, series_id, check_score=True)
    require(extra_membership['status'] == 'complete_map_list' and state['membership'][extra['series']] == extra_membership
            and extra['window'] == 'train' and len(members) == 3, 'Additional BO3 membership differs')
    return dict(format='h3-wallachia7-6719-review-v1', scope='exposed_development_only', client=client,
                inputs={**previous['inputs'], str(HEADERS[0]): HEADERS[1]},
                sourcePinsSha256=state['sourcePinsSha256'], sourceFiles=FILES,
                archiveCommitDateUsedAsSearchHint=True, targetSeries=groups, newlyCoveredMaps=gained,
                additionalCoverage=dict(row=extra, valveMembership=extra_membership),
                trainingWholeSeries=dict(before=baseline, after=training_whole_series(state, after)),
                windows={w: dict(before=row['complete'], after=current['windows'][w]['complete'])
                         for w, row in first['windows'].items()},
                strictEligibleMaps=current['strictEligibleMaps'], trainingPerformed=False,
                outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    mode = parser.parse_args().mode
    result = review()
    if mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published Wallachia 6719 report differs')
    print(json.dumps(result['trainingWholeSeries']))
