"""Verify the additional, previously exposed PC2 EWC pair, separately from the 36-map snapshot."""
import argparse
import base64
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from audit_h3_expansion import digest, exact_profiles, index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_calibration_recovery import BRACKETS, calibration_rows
from review_h3_birmingham_build import archived_replay_receipt
from review_h3_ewc_clocks import processed_before
from review_h3_ewc_transfer import check_history, compare_inputs, replay_paired, unpack
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned
from review_h3_replay_header import header
from review_h3_tier1_calibration import CACHE, PC2, MANIFEST, anchored_side, other_windows, series_key
from run_h3_discovery import map_details

PRIOR = (EVIDENCE / 's3-04-h3-tier1-calibration-extension.json', 'e0e7fb21f12291d159be3318f0c1f57fb21304c52bed1e8e90c463663089c20a')
PAIR = (CACHE / 'pc2-pair.json', '51a99cdc8f1bcbaf49ee466aa96110f7b7089c07debbb4c9ec2a2bac030667cc')
FIRST = (CACHE / 'opendota-8887325211.json', '0cbccf2c639f8fe5b96ddbac9ec90e1078405eca7ed8f7772e0124bfbf978452')
SID, IDS = '1118459', ['8887325211', '8887432754']
DONORS = ['8885380529', '8886005043']
PAIRED = '5769ed8e68fd3500b5f9f1cc8665ea73de8014c09f6e1d5135a84e061f341b32'
REPORT_SHA = 'f943d45c7e1ce496d15a5a63a8cfa6516573f85d5fdbe6e1f4badfa90f623727'


def replay(packet, work):
    original = unpack(PC2 / 'handoff.zip', work)
    root = work / 'pair'
    root.mkdir()
    files = packet['files']
    require(len(files) == len({f['name'] for f in files}) == 9, 'Attachment inventory')
    for f in files:
        data = base64.b64decode(f['bytesBase64'], validate=True)
        require(Path(f['name']).name == f['name'] and digest(data) == f['sha256'], 'Invalid attachment')
        (root / f['name']).write_bytes(data)
    # Execute only the reviewed, pinned offline scripts. Provider capture scripts are not run.
    output = root / 'h2-private-local-capture-r1.json'
    subprocess.run([sys.executable, '-I', '-B', str(root / 'scope-h2.py'), str(original), str(root), str(output)],
                   check=True, capture_output=True, timeout=30)
    scope = json.loads(output.read_bytes())
    check_history(scope['history']['maps'], set(IDS), {SID})
    require(scope['lineage']['removedHistoryCount'] == 1 and scope['lineage']['excludedMapIds'] == IDS
            and not any(m['matchId'] in IDS for m in scope['heroReceipts']), 'Sibling remained in H2')
    paired = replay_paired(root)
    require(packet['expectedReportSha256'] == PAIRED == digest((root / 'paired-inputs-final.json').read_bytes())
            and paired['removedTargetSeriesHistoryMaps'] == 1 and not paired['targetOutcomeIncluded']
            and not paired['trainingPerformed'] and not paired['scoringPerformed'], 'Unexpected paired output')
    context = json.loads((root / 'h3-context-projection-r1.json').read_bytes())
    return index(paired['rows']), context, scope


def join(parent, table):
    require(parent['featureOrder'] == table['orders'] and len(parent['rows']) == 36
            and [r['matchId'] for r in table['rows']] == IDS
            and all(r['seriesKey'] == series_key(SID) and r['window'] == 'calibration' and r['serverBuild'] == '6852'
                    and r['historyIds'] == DONORS and len(r['inputs']) == 14 for r in table['rows']),
            'Partial or changed calibration pair')
    rows = sorted(parent['rows'] + table['rows'], key=lambda r: (r['startedAt'], r['matchId']))
    require(len(index(rows)) == 38 and len({r['seriesKey'] for r in rows}) == 19, 'Duplicate map or series')
    return rows


def build(provider):
    parent, packet = read_pinned(*PRIOR), read_pinned(*PAIR)
    manifest = read_pinned(*MANIFEST)
    validation = 's3-04-h3-dreamleague29-validation-extension.json'
    sources = load_sources()
    other_maps, other_series = other_windows(sources, read_pinned(EVIDENCE / validation, manifest['receipts'][validation]))
    require(not other_maps.intersection(IDS) and not {series_key(SID), 'opendota:' + SID}.intersection(other_series)
            and packet['seriesId'] == SID and not packet['targetOutcomesIncluded'] and not packet['deployable']
            and packet['independentDisposition'] == 'excluded_as_previously_exposed'
            and parent['inventory'][SID]['maps'] == IDS and parent['inventory'][SID]['exposureIndexes'],
            'Unexpected research cohort')
    with TemporaryDirectory() as tmp:
        vectors, context, scope = replay(packet, Path(tmp).resolve())
    path, sha = BRACKETS['19785']
    bracket = read_pinned(provider / path, sha)
    membership = source_membership(bracket, IDS, SID, check_score=True)
    require(membership['status'] == 'complete_map_list' and membership['sourceMapIds'] == IDS
            and membership['bestOf'] == 2, 'Incomplete Valve BO2')
    info, = [r for r in bracket['series_infos'] if str(r['series_id']) == SID]
    cutoff = info['start_time'] * 10**6
    group = dict(start=info['start_time'], series=SID, seriesType=3, league='19785', maps=IDS,
                 teams=sorted([info['team_id_1'], info['team_id_2']]))
    archive = index(sources['history']['maps'])
    frozen = index(sources['h2']['rows'])
    require(micros(packet['commonCutoffAt']) == cutoff and IDS[0] not in archive
            and {m for m, r in archive.items() if r['seriesId'] == SID} == {IDS[1]}
            and set(context['donors']) == set(DONORS), 'Wrong cutoff, sibling or history')
    maps, clocks = {}, {}
    for mid in DONORS:
        donor = archive[mid]
        proof = parent['historyEvidence'][mid]
        clock = context['donorClocks'][mid]
        require(proof['serverBuild'] == clock['build'] == '6852' and processed_before(proof, cutoff)
                and all(clock[k] == proof[k] for k in ('parsedDateTime', 'statsDateTime'))
                and all(context['donors'][mid][k] == donor[k] for k in
                        ('matchId', 'seriesId', 'players', 'startedAtUs', 'completedAtUs', 'receiptSha256', 'radiantWin')),
                'PC2 history differs')
        maps[mid] = donor
        clocks[mid] = {k: proof[k] for k in ('parsedDateTime', 'statsDateTime')}
    baseline, receipts = {}, {}
    teams = {int(r['providerTeamId']): r['teamId'] for r in scope['teams']}
    controls = frozen[IDS[1]]
    require(set(teams.values()) == {controls['teamAId'], controls['teamBId']}, 'Different organizations')
    end = 0
    for mid in IDS:
        if mid == IDS[0]:
            game = read_pinned(*FIRST)
            raw_sha = FIRST[1]
        else:
            raw, _ = archived_replay_receipt(archive[mid], 19785, archive_root=provider)
            game, raw_sha = json.loads(raw), digest(raw)
        match, url = map_details(game, group, mid, dict(end=bracket['info']['end_timestamp']), 1788220800)
        t, = [v for v in context['targets'] if v['mapId'] == mid]
        replay_data = t['header']
        data = base64.b64decode(replay_data['headerBytesBase64'], validate=True)
        decoded = header(data)
        require(game['game_mode'] == 2 and int(match['startedAtUs']) > end and replay_data['matchId'] == mid
                and replay_data['url'] == url and replay_data['httpStatus'] == 206
                and digest(data) == replay_data['headerBytesSha256'] and decoded == replay_data['header']
                and decoded['directoryVersion'] == '6852', 'Invalid replay or map')
        end = int(match['completedAtUs'])
        side = anchored_side(teams, game['radiant_team_id'], game['dire_team_id'])
        target, = [r for r in scope['targets'] if r['matchId'] == mid]
        native = sorted(game['players'], key=lambda p: p['player_slot'])
        lineup = [dict(slot=p['player_slot'], heroId=p['hero_id'], accountId=str(p['account_id'])) for p in native]
        v = vectors[mid]
        require([p['slot'] for p in lineup] == SLOTS and lineup == target['members']
                and len({p['accountId'] for p in lineup}) == 10 and side == v['teamASide']
                and all(0 < int(p['accountId']) < 4294967295 for p in lineup)
                and (mid == IDS[0] or controls['teamASide'] == side)
                and not v['eligibilityReasons'] and v['provenance']['minimumPlayerMaps'] >= 5
                and micros(v['cutoffAt']) == cutoff, 'Wrong player, side or cutoff')
        maps[mid] = match
        stamp = datetime.fromtimestamp(game['start_time'], timezone.utc).isoformat(timespec='milliseconds')
        baseline[mid] = dict(seriesKey=series_key(SID), nominalWindow='calibration', startedAt=stamp.replace('+00:00', 'Z'),
                             teamASide=side, inputs=v['h2'])
        receipts[mid] = dict(openDota=raw_sha, header=decoded['headerSha256'],
                             minimumPlayerMaps=v['provenance']['minimumPlayerMaps'])
    names = {r['name']: r['id'] for key, cat in sources.items() if key.startswith('cat-') for r in cat.values()}
    profiles = exact_profiles(sources, names)
    ready, gaps, unknown, table = calibration_rows({series_key(SID): group}, {}, baseline, maps,
        dict.fromkeys(maps, '6852'), clocks, profiles, sources, [maps[m] for m in DONORS])
    require(not gaps and not unknown and ready == {series_key(SID): IDS}, 'Insufficient paired history')
    for row in table['rows']:
        compare_inputs(row, vectors[row['matchId']], table['orders']['H3WithProfiles'])
    rows = join(parent, table)
    return dict(format='h3-ewc-1118459-calibration-extension-v1', scope=parent['scope'], previousCommon=parent['verifiedCommon'],
                verifiedCommon=dict(maps=38, wholeSeries=19), minimumMaps=50, remainingMaps=12,
                inputs=dict(parent=PRIOR[1], packet=PAIR[1], paired=PAIRED, bracket=sha),
                historyAvailability=parent['historyAvailability'], membership=membership,
                commonCutoffAtUs=str(cutoff), historyEvidence={mid: parent['historyEvidence'][mid] for mid in DONORS},
                removedSiblingMaps=1, receipts=receipts, addedCalibrationMapIds=IDS,
                featureOrder=table['orders'], rows=rows, independentDisposition=packet['independentDisposition'],
                targetOutcomesIncluded=False, strictEligibleMaps=0, trainingPerformed=False,
                independentEvaluation=False, labelBalanceChecked=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build(Path('../dotaanalitic/.tools'))
    require(fingerprint(result) == REPORT_SHA, 'Unexpected calibration revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(**result['verifiedCommon'], sha256=fingerprint(result))))
