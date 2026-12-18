"""Rebuild two whole 1win Essence II series without fitting, scoring or exporting outcomes."""
import argparse
import base64
from datetime import datetime, timezone
import json
from math import isfinite
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import zipfile

from audit_h3_expansion import digest, index, load_sources
from audit_h3_training_profiles import client_profiles
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_calibration_recovery import _assemble_rows
from review_h3_1win_essence_ii import BRACKET, LEAGUE
from review_h3_ewc_1118590 import REPORT_SHA as PREVIOUS
from review_h3_ewc_clocks import body, clock_row, processed_before
from review_h3_ewc_transfer import compare_inputs
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned
from review_h3_replay_header import header
from review_h3_tier1_calibration import MANIFEST, anchored_side, other_windows, series_key

PARENT = (EVIDENCE / 's3-04-h3-ewc-1118590-calibration.json', PREVIOUS)
RECEIPT = (EVIDENCE / 's3-04-h3-1win-history-exposure.json',
           '9c2f5605af9d68e2f02ae9fe4ec09fe0a3042440ae1336bf3968ea7d60e10b9b')
SNAPSHOTS = Path('.tools/h3-1win-exposure-r1')
CARD = 'b1a381066157cee1a4babc8774c5459f94da35729a85a8b9835b1cf5b26d0078'
EXPLORER = '0e47d3415c22a7cf54fcde9d83ecb0d5123b8faad70a7c5709fe7d5fb15c6033'
CLIENT = '7d89d1a71895ca8fc4459d95690189edcb2f70a53ad21a9a9a64f9105e0bdc78'
PROTECTION = '934f17e507ca0bc1d3f5ee857b46729ac633f65bc89c78922a69153e1d8b1ec1'
TARGETS = {'1127063':['8927374543','8927466440'], '1127136':['8927668869','8927786392']}
IDS = [mid for ids in TARGETS.values() for mid in ids]
CUTOFFS = {'1127063':1785758628000000, '1127136':1785769378000000}
SIDES = ['dire','radiant','dire','dire']
BUILD = '6882'
SELECTED = '2026-12-17T13:55:40Z'
REPORT_SHA = '0bd82f94431aec9ae6b4aed7770acbfd2cd88e67c69a5d672faa23c78d08826b'


def packet(directory, sid, sha):
    raw = read_pinned(directory / (sha + '.json'), sha)
    require(raw['seriesId'] == sid and raw['mapIds'] == TARGETS[sid] and str(raw['leagueId']) == LEAGUE
            and raw['independentDisposition'] == 'excluded_as_previously_exposed'
            and raw['observedBuild'] == BUILD and micros(raw['cutoffAt']) == CUTOFFS[sid]
            and not any(raw[k] for k in ('targetOutcomesIncluded','trainingPerformed','deployable')),
            'Wrong development packet')
    files = {}
    for entry in raw['files']:
        name = entry['name']
        data = base64.b64decode(entry['bytesBase64'], validate=True)
        require(name not in files and digest(data) == entry['sha256'], 'Invalid attachment')
        if name.startswith('paired-inputs'):
            require(entry['sha256'] == raw['expectedPairedReportSha256'], 'Different paired report')
        files[name] = json.loads(data) if name.endswith('.json') else None
    paired, = [v for k,v in files.items() if k.startswith('paired-inputs')]
    context, = [v for k,v in files.items() if k.startswith('h3-context')]
    require(not context['targetOutcomesIncluded'] and not paired['targetOutcomeIncluded']
            and not any(paired[k] for k in ('scoringPerformed','trainingPerformed','deployable','independentEvaluation'))
            and [r['matchId'] for r in paired['rows']] == TARGETS[sid]
            and [t['mapId'] for t in context['targets']] == TARGETS[sid], 'Partial packet')
    return paired, context


def recover(pairs):
    card = read_pinned(SNAPSHOTS / 'card.json', CARD)
    path = SNAPSHOTS / 'packet.zip'
    require(digest(path.read_bytes()) == card['archive']['sha256']
            and set(card['excludedFromAllHistoryMapIds']) == set(IDS) and not card['targetOutcomesIncluded'],
            'Changed snapshot archive')
    with TemporaryDirectory() as tmp, zipfile.ZipFile(path) as z:
        projections, expected = {}, {}
        for file in card['files']:
            data = z.read(file['path'])
            sid = file['seriesId']
            require(digest(data) == file['sha256'], 'Changed capture')
            if pairs[sid]['captureSha256'] != file['sha256']:
                continue
            require(sid not in projections, 'Multiple selected captures')
            c = json.loads(data)
            projections[sid] = (c['targets'], {v['providerTeamId']:v['teamId'] for v in c['teams']})
            expected[sid] = {k:pairs[sid][k] for k in ('historyPolicy','rows')}
            Path(tmp, sid + '.json').write_bytes(data)
        require(projections.keys() == TARGETS.keys(), 'Missing capture')
        result = subprocess.run(['node','tools/research/recover-h3-1win-h2.mjs','../dotaanalitic',tmp],
                                input=canonical(dict(selectedAt=SELECTED, expected=expected)),
                                stdout=subprocess.PIPE, timeout=120, check=True)
    return projections, json.loads(result.stdout), card['archive']['sha256']


def boundaries(provider, receipt, parent, sources):
    groups = {**receipt['historyBySeries'], **TARGETS}
    registry = read_pinned(SNAPSHOTS / 'after.json','5afc45544c7ae40f861028066cddcfa8d1e60237a682906dd368ab9d6d611241')
    known = registry['inventory']
    require(receipt['revision'] in registry['revisions']
            and digest(''.join(registry['revisions']).encode()) == receipt['after']['revisionListSha256']
            and set(groups) <= set(known['openDotaSeriesIds'])
            and {m for ids in groups.values() for m in ids} <= set(known['mapIds']), 'Missing exposure')
    check_protected_groups(provider, parent, sources, groups)


def protected_splits(provider, sources, leagues):
    """Keep earlier study memberships distinct from present calibration usage."""
    guard = read_pinned(provider / 'dl30-round2-input-audit-r2.json', PROTECTION)
    require(not set(leagues).intersection(guard['historyReview']['protectedLeagues']), 'Reserved league')
    path, sha = guard['inputs']['reserved']
    reserved = read_pinned(provider.parent / path, sha)
    name = 's3-04-h3-dreamleague29-validation-extension.json'
    splits = dict(otherWindows=other_windows(sources, read_pinned(EVIDENCE / name, read_pinned(*MANIFEST)['receipts'][name])),
                  reserved=(set(reserved['excludedIds']), set(reserved['excludedSeries'])))
    for k in ('originalMapTest','repeatMapTest','localTests'):
        blocked, series = set(), set()
        path, sha = guard['historyReview']['sources'][k]
        audit = read_pinned(provider.parent / path, sha)
        for v in audit['rows'] if k == 'localTests' else audit['ledger']:
            blocked.add(v['mapId'] if k == 'localTests' else v['matchId'])
            series.add('opendota:' + str(v['seriesId']) if k == 'localTests' else v['seriesKey'])
        splits[k] = (blocked, series)
    return splits


def memberships(splits, sid, ids):
    keys = {series_key(sid), 'opendota:' + sid, sid}
    return sorted(name for name, (maps, series) in splits.items()
                  if maps.intersection(ids) or series.intersection(keys))


def check_protected_groups(provider, parent, sources, groups):
    """Check frozen splits and local reservations independently of registry exposure."""
    splits = protected_splits(provider, sources, {LEAGUE, '19917', '20026'})
    splits['calibration'] = ({r['matchId'] for r in parent['rows']}, {r['seriesKey'] for r in parent['rows']})
    for sid, ids in groups.items():
        require(not memberships(splits, sid, ids), 'Reserved or duplicate series')


def check_header(receipt):
    data = base64.b64decode(receipt['headerBytesBase64'], validate=True)
    parsed = header(data)
    require(digest(data) == receipt['headerBytesSha256'] and parsed == receipt['header']
            and parsed['directoryVersion'] == BUILD, 'Unverified replay build')
    return parsed['headerSha256']


def donors_for(context, receipt, cutoff):
    maps = context['donors']
    clocks = {}
    for r in context['donorReceipts']:
        mid, lid = r['mapId'], r['leagueId']
        m = maps[mid]
        clock = clock_row(m, r['clockReceipt'], True, league=lid, version=189)
        c = context['donorClocks'][mid]
        require(mid not in clocks and mid == m['matchId'] and mid in receipt['historyBySeries'][m['seriesId']]
                and lid in (19917,20026) and r['rawMatchSha256'] == m['receiptSha256']
                and c['build'] == BUILD and all(c[k] == clock[k] for k in ('statsDateTime','parsedDateTime'))
                and processed_before(clock, cutoff), 'Late or inconsistent history')
        clocks[mid] = dict(**clock, headerSha256=check_header(r['replay']), leagueId=str(lid))
    require(clocks.keys() == maps.keys(), 'Incomplete history checks')
    return clocks


def profile_archive(provider, sources, context):
    meta = context['clientProfile']
    raw = (provider / 'h3-window-sources/ca9626f58f1aea03ddf43e52b44fd4c4051a2e3e.txt').read_bytes()
    require(meta['build'] == BUILD and digest(raw) == CLIENT == meta['resource']['sha256']
            and meta['resource']['size'] == len(raw) and context['inputs']['npc_heroes.txt'] == CLIENT
            and all(micros(meta[k]) < min(CUTOFFS.values()) for k in ('steamTrackingCommitAt','dotabuffCommitAt')),
            'Client revision mismatch')
    names = {r['name']:r['id'] for k,cat in sources.items() if k.startswith('cat-') for r in cat.values()}
    return client_profiles(raw.decode(), names)


def check_series(sid, bracket, games, projection, context, paired, profiles, sources, replay):
    ids, cutoff = TARGETS[sid], CUTOFFS[sid]
    group, = [g for g in bracket['series_infos'] if str(g['series_id']) == sid]
    verified = source_membership(bracket, ids, sid, check_score=True)
    require(verified['status'] == 'complete_map_list' and verified['bestOf'] == 3
            and verified['sourceMapIds'] == group['match_ids'] == ids and group['start_time']*10**6 == cutoff,
            'Invalid or incomplete BO3')
    targets, teams = projection
    require(set(teams) == {str(group['team_id_1']),str(group['team_id_2'])}, 'Unbound team')
    window, = [w for w in sources['floors']['windows'] if w['name'] == 'calibration']
    games_by_id, baseline, proof = {}, {}, {}
    lineup, end = None, 0
    for mid, t, p, v in zip(ids, targets, context['targets'], paired['rows'], strict=True):
        g, h = games[mid], p['header']
        start = g['start_time']*10**6
        require(start > end and g['duration'] > 0 and g['league'] == LEAGUE and g['tier'] == 'professional'
                and (mid != ids[0] or start == cutoff) and micros(window['from']) <= cutoff
                and start < micros(window['until']), 'Invalid map chronology')
        end = start + g['duration']*10**6
        require(end < micros(window['until']) and h['matchId'] == t['matchId'] == p['mapId'] == v['matchId'] == mid
                and t['seriesId'] == p['seriesId'] == v['seriesId'] == sid
                and micros(t['cutoffAt']) == micros(p['cutoffAt']) == micros(v['cutoffAt']) == cutoff
                and h['httpStatus'] == 206 and '/' + mid + '_' in h['url'] and micros(h['fetchedAt']) <= micros(SELECTED)
                and t['receiptSha256'] == v['sourceReceiptSha256'], 'Receipt or cutoff mismatch')
        heroes = p['heroIdsInNativeSlotOrder']
        require(g['players'] == [[m['slot'],m['accountId']] for m in t['members']]
                and [m['slot'] for m in t['members']] == SLOTS
                and len({m['accountId'] for m in t['members']}) == len(set(heroes)) == 10
                and heroes == [m['heroId'] for m in t['members']]
                and t['providerTeamIds'] == [g['radiant'],g['dire']] and set(t['providerTeamIds']) == set(teams)
                and v['teamASide'] == anchored_side(teams,g['radiant'],g['dire']), 'Native lineup or side mismatch')
        current = {(t['providerTeamIds'][int(slot >= 128)],account) for slot,account in g['players']}
        require(lineup is None or lineup == current, 'Unexpected lineup change')
        lineup = current
        ref = p['catalogueRevision']
        cat = context['catalogues'][ref]
        require(ref == v['catalogueRevision'] and cat['data'] == sources['cat-'+ref]
                and micros(cat['revisionPublishedAt']) < cutoff
                and {str(k):profiles[k] for k in heroes} == p['client'], 'Unknown hero profile')
        require(not v['eligibilityReasons'] and p['donorIds'] == v['contextDonorIds']
                and set(context['donors']) == set(p['donorIds']) and len(p['donorIds']) == len(context['donors']),
                'Different history scope')
        started = datetime.fromtimestamp(g['start_time'], timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
        games_by_id[mid] = dict(matchId=mid, startedAtUs=str(start), seriesId=sid,
                                players=[dict(slot=m['slot'], heroId=m['heroId']) for m in t['members']])
        baseline[mid] = dict(seriesKey=series_key(sid), nominalWindow='calibration', startedAt=started,
                             teamASide=v['teamASide'], inputs=replay['rows'][mid]['inputs'])
        proof[mid] = dict(receiptSha256=t['receiptSha256'], headerSha256=check_header(h),
                          profileReasons=v['profileReasons'])
    return games_by_id, baseline, proof


def check_frozen_history(rows, maps):
    """Reproduce only the two withdrawn packets. Never use these rows for new additions."""
    hashes = {'1127063':'2fe35f5dfa9b65acef267d1058d6fa59cd1663572b373005c10ca5de670ea4bb',
              '1127136':'fff999a986c3470eb2cce6313617d3d9e45798a192838a57512ef07b8bc114f7'}
    sid = next((k for k, ids in TARGETS.items() if [r['matchId'] for r in rows] == ids), None)
    require(sid in hashes and all(row['seriesKey'] == series_key(sid)
            and fingerprint([maps[mid] for mid in row['historyIds']]) == hashes[sid] for row in rows),
            'Only frozen 1win history may be replayed')


def compute(sid, targets, baseline, context, paired, profiles, sources, clocks, replay):
    donors = context['donors']
    pool = [donors[mid] for mid in context['targets'][0]['donorIds']]
    maps = {**targets, **donors}
    key = series_key(sid)
    def run(rows):
        ready, gaps, unknown, table = _assemble_rows({key:dict(maps=TARGETS[sid])}, {}, rows, maps,
            dict.fromkeys(maps, BUILD), {mid:{k:c[k] for k in ('parsedDateTime','statsDateTime')}
                                         for mid,c in clocks.items()}, {BUILD:profiles}, sources, pool,
            verify=check_frozen_history)
        require(not gaps and not unknown and ready == {key:TARGETS[sid]}, 'Incomplete H3')
        return table
    table = run(baseline)
    reverse = run({mid:dict(r, teamASide='dire' if r['teamASide']=='radiant' else 'radiant',
                            inputs={k:-x for k,x in r['inputs'].items()}) for mid,r in baseline.items()})
    for row, swap, v in zip(table['rows'],reverse['rows'],paired['rows'],strict=True):
        require(row['matchId'] == swap['matchId'] and all(abs(x+y) <= 1e-12
                for x,y in zip(row['inputs'],swap['inputs'],strict=True)), 'Side reversal failed')
        # PC2 excludes 19 R2 maps for account continuity. Only Elo differs. Validate the original
        # vector against its own identity control, then retain PC1 R2 for the common table.
        remote = replay['rows'][row['matchId']]['pc2Control']
        control = dict(row, inputs=[remote['eloLogit'], *row['inputs'][1:]])
        compare_inputs(control, v, table['orders']['H3WithProfiles'])
    return table


def join(parent, tables, evidence):
    additions = []
    for sid, ids in TARGETS.items():
        table = tables[sid]
        rows = table['rows']
        require(table['orders'] == parent['featureOrder'] and [r['matchId'] for r in rows] == ids
                and micros(rows[0]['startedAt']) == CUTOFFS[sid] < micros(rows[1]['startedAt']), 'Partial BO3')
        donors = evidence[sid]['historyIds']
        require(len(donors) == len(set(donors)) == (6 if sid == '1127063' else 4)
                and not set(donors).intersection(IDS), 'Target in history or duplicate donor')
        for row in rows:
            require(row['seriesKey'] == series_key(sid) and row['window'] == 'calibration'
                    and row['featureHistoryCutoffAtUs'] == str(CUTOFFS[sid]) and row['serverBuild'] == BUILD
                    and row['historyIds'] == donors and row['teamASide'] == SIDES[IDS.index(row['matchId'])]
                    and len(row['inputs']) == 14 and all(isfinite(x) for x in row['inputs']), 'Invalid calibration row')
        additions.extend(rows)
    rows = sorted(parent['rows'] + additions, key=lambda r:(r['startedAt'],r['matchId']))
    require(len(rows) == len(index(rows)) == 46 and len({r['seriesKey'] for r in rows}) == 23
            and [r for r in rows if r['matchId'] not in IDS] == parent['rows'], 'Changed parent or duplicate target')
    return rows


def build(provider=Path('../dotaanalitic/.tools'), packets=Path('.tools/pc2-check-1217-1632')):
    parent, receipt, sources = read_pinned(*PARENT), read_pinned(*RECEIPT), load_sources()
    boundaries(provider, receipt, parent, sources)
    bracket = read_pinned(Path('.tools/h3-1win-20009') / BRACKET[0], BRACKET[1])
    require(str(bracket['info']['league_id']) == LEAGUE, 'Wrong league')
    archive = read_pinned(provider / 'bo3-fresh-final/readback-s3-09-bo3-fresh-history-sources.json', EXPLORER)
    page, = [v for v in archive['explorer'].values() if all(mid in v['body'] for mid in IDS)]
    require(digest(page['body'].encode()) == page['sha256'] and 'm.lobby_type=1' in page['query'],
            'Unverified professional map projection')
    selected = [r for r in json.loads(page['body'])['rows'] if r['id'] in IDS]
    games = {r['id']:r for r in selected}
    require(len(selected) == len(games) == len(IDS), 'Missing or duplicate OpenDota target')
    pairs, contexts, evidence, tables = {}, {}, {}, {}
    for sid in TARGETS:
        pairs[sid], contexts[sid] = packet(packets,sid,receipt['snapshot']['inputs']['pc2_'+sid])
    full, early = contexts.values()
    require(full['clientProfile'] == early['clientProfile'] and full['catalogues'] == early['catalogues']
            and set(full['donors']) == set(receipt['snapshot']['inventory']['mapIds']), 'Different sources')
    profiles = profile_archive(provider,sources,full)
    projections, replay, zip_sha = recover(pairs)
    for sid, context in contexts.items():
        # Keep each frozen PC2 capture's exact source boundary. Two receipts arrived after the first capture.
        require(context['donors'] == {k:v for k,v in full['donors'].items()
                if int(v['fetchedAtUs']) <= int(context['snapshotAtUs'])}, 'Changed donor selection')
        clocks = donors_for(context, receipt, CUTOFFS[sid])
        targets, baseline, proof = check_series(sid,bracket,games,projections[sid],context,pairs[sid],profiles,sources,replay)
        tables[sid] = compute(sid,targets,baseline,context,pairs[sid],profiles,sources,clocks,replay)
        evidence[sid] = dict(targets=proof, historyIds=context['targets'][0]['donorIds'], historyEvidence=clocks,
                             historySnapshotAtUs=context['snapshotAtUs'], captureSha256=pairs[sid]['captureSha256'])
    rows = join(parent,tables,evidence)
    result = dict(format='h3-1win-essence-ii-calibration-v1', scope=parent['scope'], selectedAt=SELECTED,
                inputs=dict(parent=PREVIOUS, exposure=RECEIPT[1], bracket=BRACKET[1], explorer=EXPLORER,
                            explorerPage=page['sha256'], explorerFetchedAt=page['fetchedAt'], client=CLIENT,
                            snapshots=zip_sha, card=CARD, protection=PROTECTION, sourcePins=digest(
                                Path('tools/research/h3-expansion-source-pins.json').read_bytes())),
                previousCommon=parent['verifiedCommon'], verifiedCommon=dict(maps=46,wholeSeries=23),
                minimumMaps=50, remainingMaps=4, addedCalibrationMapIds=IDS, series=evidence,
                guard=receipt['after'], wholeRegistryInventoryVerified=False, build=BUILD,
                clientProvenance=full['clientProfile'], leagueId=LEAGUE,
                historyAvailability=parent['historyAvailability'], h2PolicyForAddedRows='pc1_r2_first_map_cutoff_pc2_control_only',
                recovered=replay, featureOrder=parent['featureOrder'], rows=rows,
                independentDisposition='excluded_as_previously_exposed', targetOutcomesIncluded=False,
                strictEligibleMaps=0, frozenH2Changed=False, trainingPerformed=False, scoringPerformed=False,
                independentEvaluation=False, labelBalanceChecked=False, deployable=False)
    require(fingerprint(result) == REPORT_SHA, 'Unexpected calibration revision')
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(**result['verifiedCommon'],sha256=fingerprint(result))))
