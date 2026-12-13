"""Verify the 6723 client resource and prior history for both maps of Wallachia 7 series 1073989."""
import argparse
from datetime import datetime
from hashlib import sha1
import json
from pathlib import Path

from audit_h3_expansion import digest, index, inspect_history
from plan_h3_receipt_recovery import recovery_state
from plan_h3_wallachia7_history import LAST, joint_request
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_dreamleague_6791 import historical_pool, read_archived_profile, verify_client
from review_h3_dreamleague_two_series import changed_coverage
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import clock_row, coverage
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save
from review_h3_wallachia7 import BLAST_6697, BRACKETS, LEAGUE, build_baseline
from review_h3_wallachia7_1072558 import REPORT as PREVIOUS
from review_h3_wallachia7_history import PROFILE, verified_series, verify_archived_map
import review_h3_wallachia7_6719 as archive_6719


BUILD = '6723'
SERIES = '1073989'
REVISION = 'e1b07d23aa36fa6062ea18a54490ae02fc555839'
CACHE = Path('.tools/h3-wallachia7-6723')
OUTPUT = Path('docs/evidence/s3-04-h3-wallachia7-6723.json')
BASE = (PREVIOUS, '7049bbe83f8fda8b7532438b9265427b17fc8cbfa10abae8446077a1a7c80653')
TREE = (CACHE / 'tree.json', '0e5f9329c2594422029a12b08891f25dbc50f2804cde887a126e8196c8b6090c')
VERSION = (CACHE / 'steam.inf', 'd465328a200fa9de167d7dc3288a873e59f7cbd0e5a99b41139461b21152ad59')
WITNESSES = ['8726823865', '8726866965', '8727000120']
RESERVE = '8727085868'


def verify_tree_files(tree, files):
    require(tree['sha'] == REVISION and tree['truncated'] is False, 'Invalid 6723 tree')
    blobs = {}
    for path, data in files.items():
        matches = [row for row in tree['tree'] if row['path'] == path]
        require(len(matches) == 1, 'Expected one archived file at ' + path)
        row = matches[0]
        blob = sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()
        require(row['type'] == 'blob' and row['size'] == len(data) and row['sha'] == blob,
                'Archived file differs from Git tree: ' + path)
        blobs[path] = blob
    return blobs


def archive_profile(profile_6719):
    tree = read_pinned(*TREE)
    version = VERSION[0].read_bytes()
    require(digest(version) == VERSION[1], 'Changed version bytes')
    heroes = (archive_6719.CACHE / 'npc_heroes.txt').read_bytes()
    # The 6723 Git tree identifies the exact same bytes as the CRC-checked 6719 resource.
    blobs = verify_tree_files(tree, {'dota/steam.inf': version, 'dota/scripts/npc/npc_heroes.txt': heroes})
    index = (archive_6719.CACHE / 'pak01_dir.txt').read_bytes()
    resource = verify_client(version, index, heroes, build=BUILD)
    require(resource == profile_6719['resource'], 'Unexpected hero resource change')
    commits = read_pinned(archive_6719.CACHE / 'dotabuff-commits.json',
                          archive_6719.FILES['dotabuff-commits.json'])
    revision, = [r for r in commits if r['sha'] == REVISION and r['commit']['message'] == f'Client {BUILD}']
    return dict(build=BUILD, resource=resource, dotabuffRevision=REVISION, gitBlobs=blobs,
                archiveCommitAt=revision['commit']['committer']['date'], identicalHeroResourceBuild='6719')


def review(root):
    previous, first_history, profile = (read_pinned(*pin) for pin in (BASE, LAST, PROFILE))
    state = recovery_state(Path('.tools'))
    require(state['sourcePinsSha256'] == previous['sourcePinsSha256'], 'H3 corpus changed')
    sources = state['sources']
    maps = index(sources['history']['maps'])
    valve = read_pinned(*BRACKETS)[LEAGUE]
    archive = read_pinned(valve['file'], valve['sha256'])
    require(valve['status'] == 200 and str(archive['info']['league_id']) == LEAGUE, 'Wrong league')
    membership = verified_series(archive, maps, SERIES)
    series_key = json.dumps(['opendota', SERIES], separators=(',', ':'))
    require(state['membership'][series_key] == membership, 'Target BO3 membership changed')
    targets = sorted([maps[mid] for mid in membership['sourceMapIds']], key=lambda m: int(m['startedAtUs']))

    builds, clocks, profiles = build_baseline(state, read_pinned(*BLAST_6697))
    for batch in (read_pinned(*archive_6719.HEADERS), first_history, previous):
        add_observations(batch, builds, clocks)
    prior_client, profile_values = read_archived_profile(
        sources, build=archive_6719.BUILD, cache=archive_6719.CACHE, hashes=archive_6719.FILES,
        tracker_revision=archive_6719.TRACKER, dotabuff_revision=archive_6719.DOTABUFF,
    )
    require(prior_client == profile['client'], '6719 profile changed')
    profiles[archive_6719.BUILD] = profile_values
    initial, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    baseline = training_whole_series(state, before)
    require(baseline == previous['trainingWholeSeries']['after'] and
            {w: r['complete'] for w, r in initial['windows'].items()}
            == {w: r['after'] for w, r in previous['windows'].items()}, 'Coverage baseline differs')

    client = archive_profile(prior_client)
    earliest = int(datetime.fromisoformat(client['archiveCommitAt']).timestamp()) * 10**6
    bracket_ids = {str(mid) for info in archive['series_infos'] for mid in info['match_ids']}
    pool = [m for m in historical_pool(maps, builds, build=BUILD) if m['matchId'] in bracket_ids
            and int(m['startedAtUs']) >= earliest]
    known, options = inspect_history(targets[0], pool, clocks)
    option_count, selected = joint_request(targets, known, options)
    require(len(targets) == 2 and not known and selected == WITNESSES, 'Initial history plan differs')

    donors = [*selected, RESERVE]
    receipts, hashes = {}, {}
    load_receipts(CACHE, [*donors, *('stratz-' + mid for mid in donors)], receipts, hashes)
    headers, historical, sources_by_map = {}, {}, {}
    for mid in donors:
        require(mid not in builds, 'Historical map was already checked')
        donor = maps[mid]
        path, url = verify_archived_map(root, donor)
        require(receipts[mid]['url'] == url, 'Replay locator differs')
        header = captured_header(mid, donor, receipts[mid])
        require(header['serverBuild'] == BUILD, 'History uses another build')
        headers[mid] = header
        historical[mid] = clock_row(donor, receipts['stratz-' + mid], True, league=int(LEAGUE), version=183)
        origin = verified_series(archive, maps, donor['seriesId'])
        sources_by_map[mid] = dict(path=path, payloadSha256=donor['receiptSha256'], valveSeriesId=origin['valveSeriesId'])

    for mid in selected:
        add_observations(dict(headers={mid: headers[mid]}, historicalClocks={mid: historical[mid]}), builds, clocks)
    known, options = inspect_history(targets[0], pool, clocks)
    _, backup = joint_request(targets, known, [m for m in options if m['matchId'] not in builds])
    require(backup == [RESERVE], 'Reserve plan differs')
    add_observations(dict(headers={RESERVE: headers[RESERVE]}, historicalClocks={RESERVE: historical[RESERVE]}), builds, clocks)
    profiles[BUILD] = profile_values
    current, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    results = []
    for target in targets:
        mid = target['matchId']
        row = after[mid]
        require(row['build'] == BUILD and row['window'] == 'train' and row['series'] == series_key,
                'Target build or cohort changed')
        results.append(dict(matchId=mid, startedAtUs=target['startedAtUs'], completeBefore=before[mid]['complete'],
                            completeAfter=row['complete'], history=coverage([maps[i] for i in row['timely']], target)))
    gained = changed_coverage(before, after)
    require(all(after[mid]['window'] == 'train' for mid in gained), 'Unexpected change outside training')
    return dict(format='h3-wallachia7-6723-review-v1', scope='exposed_development_only', client=client,
                inputSha256={p.as_posix(): sha for p, sha in (BASE, LAST, PROFILE, TREE, VERSION)},
                sourcePinsSha256=state['sourcePinsSha256'], receiptSha256=hashes, archivedOpenDota=sources_by_map,
                initialPlan=dict(minimumCombinations=option_count, candidates=selected, reserve=RESERVE),
                archiveCommitDateUsedAsSearchHint=True, targetMembership=membership, targets=results,
                headers=headers, historicalClocks=historical, newlyCoveredMaps=gained,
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
        require(result == json.loads(OUTPUT.read_bytes()), 'Published coverage report differs')
    print(json.dumps(result['trainingWholeSeries']))
