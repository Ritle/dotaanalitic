"""Audit shared history for a Wallachia 7 BO3 without scoring target outcomes."""
import argparse
import json
from pathlib import Path

from audit_h3_expansion import index, inspect_history
from plan_h3_receipt_recovery import recovery_state
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_build import archived_replay_url
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_dreamleague_two_series import changed_coverage
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_first_batches import audit_rows, source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save, sha
from review_h3_wallachia7 import BLAST_6697, BRACKETS, LEAGUE, build_baseline
from review_h3_wallachia7_6719 import BUILD, CACHE, DOTABUFF, FILES, HEADERS, REPORT, TRACKER


PROFILE = (REPORT, '34cbc1704985474d947c795e8fcf9d6f00b47a77d864e8aa04bc23f91e0b15de')
OUTPUT = Path('docs/evidence/s3-04-h3-wallachia7-history.json')
CAPTURES = Path('.tools/h3-wallachia7-history')
SERIES = '1072693'
DONOR = '8720777640'


def common_history(targets, maps):
    pending = [row for row in targets if not row['complete']]
    require(len(pending) == 2, 'Expected two incomplete drafts')
    options = []
    for row in pending:
        candidates = row['candidateSupplementsAfterArchiveCommit']
        ids = {c['matchId'] for c in candidates}
        require(len(ids) == len(candidates) and all(
            maps[c['matchId']]['receiptSha256'] == c['payloadSha256'] for c in candidates
        ), 'Duplicate or changed history candidate')
        options.append(ids)
    return sorted(set.intersection(*options), key=lambda mid: (int(maps[mid]['startedAtUs']), mid))


def verified_series(archive, maps, sid):
    members = {mid for mid, m in maps.items() if m['seriesId'] == sid}
    result = source_membership(archive, members, sid, check_score=True)
    require(result['status'] == 'complete_map_list' and result['bestOf'] == 3, 'Unverified BO3 membership')
    return result


def verify_archived_map(root, donor):
    mid = donor['matchId']
    url = archived_replay_url(donor, int(LEAGUE), archive_root=root)
    path = f'v1-retest-collection-20261106/store/outcomes/map-{mid}.1.json'
    row = json.loads((root / path).read_bytes())
    obs = row.get('record', row)['observation']
    require(sha(obs['rawBody'].encode()) == donor['receiptSha256']
            and verify_locator(donor, json.loads(obs['rawBody']), league=LEAGUE) == url,
            'Archived OpenDota projection differs')
    return path, url


def review(root):
    previous = read_pinned(*PROFILE)
    state = recovery_state(Path('.tools'))
    require(previous['sourcePinsSha256'] == state['sourcePinsSha256'], 'H3 corpus changed')
    sources = state['sources']
    maps = index(sources['history']['maps'])
    group, = [g for g in previous['targetSeries'] if g['valveMembership']['valveSeriesId'] == SERIES]
    options = common_history(group['targets'], maps)
    require(options and options[0] == DONOR, 'First shared candidate changed')
    donor = maps[DONOR]
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE
            and donor['seriesId'] != SERIES, 'Unexpected league or same-series history')
    membership = verified_series(archive, maps, SERIES)
    require(membership == group['valveMembership'] == state['membership'][group['seriesKey']],
            'Target BO3 changed')
    origin = verified_series(archive, maps, donor['seriesId'])
    path, url = verify_archived_map(root, donor)
    receipts, hashes = {}, {}
    load_receipts(CAPTURES, [DONOR, 'stratz-' + DONOR], receipts, hashes)
    require(receipts[DONOR]['url'] == url, 'Replay locator differs')
    header = captured_header(DONOR, donor, receipts[DONOR])
    require(header['serverBuild'] == BUILD, 'History uses another build')
    clock = clock_row(donor, receipts['stratz-' + DONOR], True, league=int(LEAGUE), version=183)

    builds, clocks, profiles = build_baseline(state, read_pinned(*BLAST_6697))
    add_observations(read_pinned(*HEADERS), builds, clocks)
    client, profiles[BUILD] = read_archived_profile(sources, build=BUILD, cache=CACHE, hashes=FILES,
                                                    tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    require(client == previous['client'] and DONOR not in builds, 'Profile or history baseline changed')
    initial, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    baseline = training_whole_series(state, before)
    require(baseline == previous['trainingWholeSeries']['after'] and
            {w: r['complete'] for w, r in initial['windows'].items()}
            == {w: r['after'] for w, r in previous['windows'].items()}, 'Coverage baseline differs')

    headers, historical = {DONOR: header}, {DONOR: clock}
    add_observations(dict(headers=headers, historicalClocks=historical), builds, clocks)
    current, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    targets = []
    for mid in membership['sourceMapIds']:
        row = after[mid]
        require(row['build'] == BUILD and row['window'] == 'train' and row['series'] == group['seriesKey'],
                'Target moved to another build, window or series')
        timely, _ = inspect_history(maps[mid], [donor], clocks)
        require(bool(timely) == (DONOR in row['timely']), 'History cutoff mismatch')
        prior, = [r for r in group['targets'] if r['matchId'] == mid]
        require(prior['timelyHistoryIds'] == before[mid]['timely'] and prior['complete'] == before[mid]['complete'],
                'Target coverage baseline differs')
        targets.append(dict(matchId=mid, startedAtUs=maps[mid]['startedAtUs'], timelyDonor=bool(timely),
                            before=coverage([maps[i] for i in before[mid]['timely']], maps[mid]),
                            after=coverage([maps[i] for i in row['timely']], maps[mid]), complete=row['complete']))

    gains = changed_coverage(before, after)
    require(all(after[mid]['window'] == 'train' and DONOR in after[mid]['timely'] for mid in gains),
            'Unexpected coverage gain')
    return dict(format='h3-wallachia7-history-v1', scope='exposed_development_only',
                inputs={**previous['inputs'], str(PROFILE[0]): PROFILE[1]}, sourcePinsSha256=state['sourcePinsSha256'],
                openDotaArchivePath=path, openDotaPayloadSha256=donor['receiptSha256'], receiptSha256=hashes,
                headers=headers, historicalClocks=historical, sharedCandidates=options, donorMembership=origin,
                targetMembership=membership, targets=targets, newlyCoveredMaps=gains,
                otherGains=[after[mid] for mid in gains if mid not in membership['sourceMapIds']],
                trainingWholeSeries=dict(before=baseline, after=training_whole_series(state, after)),
                windows={w: dict(before=r['complete'], after=current['windows'][w]['complete'])
                         for w, r in initial['windows'].items()}, strictEligibleMaps=current['strictEligibleMaps'],
                trainingPerformed=False, outcomesScored=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    result = review(args.archive_root)
    if args.mode == 'write':
        save(OUTPUT, result)
    else:
        require(result == json.loads(OUTPUT.read_bytes()), 'Published history report differs')
    print(json.dumps(result['trainingWholeSeries']))
