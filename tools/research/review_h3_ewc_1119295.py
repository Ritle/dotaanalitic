"""Offline EWC 1119295 replay. Reuse verified history and test necessary H3 pair coverage."""
import argparse
import base64
import json
from pathlib import Path
import subprocess

from audit_h3_expansion import digest, index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_1win_calibration import REPORT_SHA as PARENT
from review_h3_birmingham_build import archived_replay_receipt, pair_coverage
from review_h3_ewc_1118590 import SOURCES, VERIFIED, REPORT_SHA as HISTORY_SHA
from review_h3_ewc_clocks import processed_before
from review_h3_ewc_openers import group_for
from review_h3_late_pilot_builds import captured_header, read_pinned
from review_h3_replay_header import header
from review_h3_tier1_calibration import MANIFEST, anchored_side, other_windows, series_key

SID, IDS = '1119295', ['8891325877','8891438996']
CUTOFF, BUILD = 1783770895, '6857'
SELECTED = '2026-12-17T14:40:10Z'
WORK = Path('.tools/h3-ewc-1119295-pc1')
PACKETS = Path('.tools/pc2-check-1217-1632')
PC2 = '1e90530de696c9e4dcc6f12042cf37097ad64597ab10f715a6b515e804587e1d'
PILOT = '59dc4959f9bd8092ccda5b0ccdee4f295e8c64dff048f6330161f0e9d1395234'
EARLIER = '2529be84da001bb7e26973603a3b6934bcb9bc198e3a176f21fe13485d65e82e'
CONTROL = Path('.tools/h3-1win-exposure-r1/1127063-inputs.json')
SCAN = '47cb5ef40c915165c2905b4cdb9e9dce58e3b9796fc385e754d96bfcef475cbe'
REPLAYS = {
    '8891325877': (WORK / 'valve-8891325877.json', '267ddd8b57dff6c93496574df8a55551bf4ccdd599f21dd9503e47c0e66d2b18'),
    '8889733840': (WORK / 'valve-8889733840.json', 'aeabfbbc89d32d6d77d2c7f5966ab3d54aa046a0116e55fc93684a14fbb08c9d'),
    '8889538949': (Path('.tools/h3-ewc-first-maps/8889538949.json'),
                   '7bb0aeadddba35e6439eb55195c0c756d5a91f54500ce1fe11012b1c89abd577'),
}
PREVIOUS = {
    '8890206902': (Path('.tools/h3-1win-calibration-r1/pc2-1119035.json'),
                   '88805a8f9236eeb10f5db7a16bd8a745995600d58be075c77e749248af2fb5cd'),
    '8889914618': (WORK / 'pc2-1119737.json','a5fd28ceea139eb34d7d99f31be24f1ced1c7aab31a09dc47b54719414b41789'),
    '8891227605': (Path('.tools/h3-1win-calibration-r1/pc2-1119241.json'),
                   'b20d528a8a25cc36c577e308b675afad71a8fd01639aeb5f619bafa470faac5e'),
}
REPORT_SHA = 'de7b7576dd0e4cb41edd15978880ca042cbf2ccdd48812e5e0d614e806196f8a'


def packet(sha):
    return read_pinned(PACKETS / (sha + '.json'),sha)


def decoded(proof, key, checksum):
    raw = base64.b64decode(proof[key],validate=True)
    parsed = header(raw)
    require(digest(raw) == proof[checksum] and parsed == proof['header'], 'Header bytes differ')
    return parsed['directoryVersion']


def local_build(mid, archive, provider):
    receipt = read_pinned(*REPLAYS[mid])
    _, url = archived_replay_receipt(archive[mid],19785,archive_root=provider)
    proof = captured_header(mid,archive[mid],receipt)
    require(proof['url'] == url and proof['httpStatus'] == 206 and micros(proof['fetchedAt']) <= micros(SELECTED),
            'Wrong replay source')
    return proof['serverBuild']


def confirm_targets(provider, archive, pc2, scope):
    bracket = read_pinned(provider / 'h3-gqueue-brackets/19785.json',scope['brackets']['19785'])
    group = group_for(bracket,SID,IDS)
    require(group['start'] == CUTOFF and micros(pc2['commonCutoffAt']) == CUTOFF*10**6
            and pc2['seriesId'] == SID and pc2['mapIds'] == IDS and not pc2['targetOutcomesIncluded'],
            'Changed BO2 scope')
    source = read_pinned(provider / 's304-history-coverage-source-r1.json',scope['catalogueSha256'])['source']
    candidates = index(source['candidates'])
    proof = pc2['secondMapReplayEvidence']
    require(proof['matchId'] == IDS[1] and proof['seriesId'] == SID
            and proof['discoveryReceiptSha256'] == proof['pc2LineupReceiptSha256'] == archive[IDS[1]]['receiptSha256']
            and proof['localLineupMatchesProvider'] is True, 'Wrong second map projection')
    builds = [local_build(IDS[0],archive,provider), decoded(proof,'headerBytesBase64','headerBytesSha256')]
    require(builds == [BUILD,BUILD], 'Target build mismatch')
    targets, anchors, lineup, end = [], {}, None, 0
    for mid in IDS:
        m, row = archive[mid], candidates[mid]
        raw, _ = archived_replay_receipt(m,19785,archive_root=provider)
        g = json.loads(raw)
        org = [g['radiant_team_id'],g['dire_team_id']]
        teams = [row['radiantTeamId'],row['direTeamId']]
        require(sorted(org) == sorted(group['teams']) and g['lobby_type'] == 1 and g['game_mode'] == 2
                and m['isPro'] is True and m['seriesId'] == SID and end < g['start_time']
                and (mid != IDS[0] or g['start_time'] == CUTOFF)
                and g['start_time']*10**6 == int(m['startedAtUs']) == int(row['startedAtUs'])
                and (g['start_time']+g['duration'])*10**6 == int(m['completedAtUs']), 'Map or time mismatch')
        for k,v in zip(org,teams,strict=True):
            require(anchors.setdefault(k,v) == v, 'Conflicting organization')
        native = sorted(g['players'],key=lambda p:p['player_slot'])
        require([p['player_slot'] for p in native] == SLOTS
                and [(p['player_slot'],p['hero_id']) for p in native] == [(p['slot'],p['heroId']) for p in m['players']]
                and len({p['account_id'] for p in native}) == len({p['hero_id'] for p in native}) == 10,
                'Invalid native slots')
        current = {(org[int(p['player_slot']>=128)],p['account_id']) for p in native}
        require(lineup is None or lineup == current, 'Unexpected lineup change')
        lineup, end = current, g['start_time']+g['duration']
        targets.append(dict(matchId=mid, startedAtUs=m['startedAtUs'], receipt=m['receiptSha256'], teams=teams,
                            teamASide=anchored_side(anchors,*org), slots=SLOTS,
                            players=[[str(p['account_id']),p['hero_id']] for p in native]))
    return targets


def recover(provider, targets, pc2, scope):
    verified = read_pinned(*VERIFIED)
    history = read_pinned(EVIDENCE / 's3-04-h3-ewc-1118590-calibration.json',HISTORY_SHA)
    evidence = history['earlyMaps']['history']
    require(history['inputs']['verifiedHistory'] == VERIFIED[1] and history['inputs']['sourceManifest'] == SOURCES[1]
            and len(evidence) == 8 and index(verified['maps']).keys() == evidence.keys()
            and len(scope['history']) == 4 and SID not in scope['history'] and not set(evidence).intersection(IDS),
            'Different supplement or target leakage')
    for mid, row in evidence.items():
        require(mid in scope['history'][row['seriesId']] and int(row['completedAtUs']) < CUTOFF*10**6
                and processed_before(row,CUTOFF*10**6), 'Late player history')
    cmd = ['node','tools/research/recover-h3-ewc-1118590-h2.mjs',provider.parent,VERIFIED[0],CONTROL]
    result = subprocess.run(cmd,input=canonical(dict(series=SID,targets=targets,selectedAt=SELECTED)),
                            stdout=subprocess.PIPE,timeout=140,check=True)
    h2 = json.loads(result.stdout)
    for mid, ref in zip(IDS,pc2['h2LocalReceiptCounts'],strict=True):
        row = h2['rows'][mid]
        require(mid == ref['matchId'] and ref['eligibleHistoryCount'] == row['pc2Control']['before']['nRaw']
                and ref['playersMeetingMinimum'] == row['before']['playersMeetingMinimum'] == 8
                and [(p['slot'],p['frozenEligibleMaps']) for p in ref['deficits']]
                    == [(p['slot'],p['before']) for p in row['deficits']]
                and all(p['after'] == 10 for p in row['deficits'])
                and row['after']['playersMeetingMinimum'] == row['pc2Control']['after']['playersMeetingMinimum'] == 10,
                'Player history parity failed')
    return h2


def checked_pool(receipt):
    require(digest(receipt['body'].encode()) == receipt['sha256']
            and micros(receipt['fetchedAt']) <= micros(SELECTED), 'Unverified Explorer page')
    body = json.loads(receipt['body'])
    rows = body['rows']
    require(body['rowCount'] == len(rows) == 48 and all(r['total'] == len(rows) for r in rows)
            and len({r['match_id'] for r in rows}) == len(rows), 'Partial or duplicate page')
    pool = {}
    for r in rows:
        mid, sid = r['match_id'], r['series_id']
        start, end = r['start_time'], r['start_time'] + r['duration']
        require(mid not in IDS and sid != SID and r['tier'] in ('professional','premium') and r['lobby_type'] == 1
                and CUTOFF-48*3600 <= start < end < CUTOFF and r['slots'] == SLOTS
                and len(set(r['heroes'])) == len(r['heroes']) == 10 and all(type(i) is int and i>0 for i in r['heroes']),
                'Non-professional, malformed, late or same-series map')
        if not sid or sid == '0' or r['game_mode'] != 2:
            continue
        pool[mid] = dict(matchId=mid, seriesId=sid, startedAtUs=str(start*10**6), completedAtUs=str(end*10**6),
                         players=[dict(slot=k,heroId=v) for k,v in zip(SLOTS,r['heroes'],strict=True)])
    return pool


def build_proofs(provider, archive, parent):
    # The five previously admitted targets are used only to rule out builds, never as new labels.
    builds = {mid:row['serverBuild'] for mid,row in index(parent['rows']).items()}
    item, = [v for v in packet(EARLIER)['replayEvidence']['items'] if v['matchId']=='8888682602']
    require(item['localReceiptSha256'] == archive['8888682602']['receiptSha256'], 'Wrong 1118710 map')
    builds['8888682602'] = decoded(item,'decodedHeaderBase64','decodedHeaderSha256')
    for mid in ('8889733840','8889538949'):
        builds[mid] = local_build(mid,archive,provider)
    witness = read_pinned(*PREVIOUS['8889914618'])['openDotaScan']['secondMapDireBuildEvidence']['8889914618']
    builds['8889914618'] = witness['directoryVersion']
    for mid, proof in [('8890206902', read_pinned(*PREVIOUS['8890206902'])['h3EventPoolScreen']['replayHeaders']),
                       ('8891227605', read_pinned(*PREVIOUS['8891227605'])['replayEvidence'])]:
        r = proof[mid]
        require(r['serverBuild'] == r['replayHeader']['directoryVersion'] and r['gameMode']==2 and r['lobbyType']==1,
                'Conflicting replay projection')
        builds[mid] = r['serverBuild']
    return builds


def disposition(build, clock, cutoff):
    require(isinstance(build,str) and build.isdecimal(), 'No build evidence')
    if build != BUILD:
        return 'different_build'
    # PC2 checked a later target. Its timely boolean is not valid at this series start.
    require(clock and all(type(clock.get(k)) is int for k in ('parsedDateTime','statsDateTime')), 'Missing clock')
    return 'needs_full_review' if processed_before(clock,cutoff*10**6) else 'processed_too_late'


def screen(provider, archive, parent):
    receipt = read_pinned(WORK / 'prior-48h.json',SCAN)
    pool = checked_pool(receipt)
    builds = build_proofs(provider,archive,parent)
    clocks = packet(PILOT)['historicalProcessing']
    previous = index(parent['rows'])
    exclusions = {}
    for target, key in zip(IDS,['radiantAlly','direAlly'],strict=True):
        hits = {}
        for mid, row in pool.items():
            if not pair_coverage([row],archive[target])[key]:
                continue
            if mid in previous:
                require(previous[mid]['seriesKey'] == series_key(row['seriesId'])
                        and micros(previous[mid]['startedAt']) == int(row['startedAtUs']), 'Prior series mismatch')
            else:
                stored = archive[mid]
                require(all(row[k]==stored[k] for k in ('startedAtUs','completedAtUs','seriesId'))
                        and stored['isPro'] is True and row['players'] == [
                            dict(slot=p['slot'],heroId=p['heroId']) for p in stored['players']], 'Prior projection mismatch')
            build = builds.get(mid)
            clock = clocks.get(mid)
            reason = disposition(build,clock,CUTOFF)
            require(reason != 'needs_full_review', 'Timely witness found, repeat full series review')
            hits[mid] = dict(seriesId=row['seriesId'],build=build,reason=reason)
            if build == BUILD:
                require(int(row['completedAtUs']) <= min(clock['parsedDateTime'],clock['statsDateTime'])*10**6
                        and max(clock['parsedDateTime'],clock['statsDateTime'])*10**6
                        <= micros(clock['fetchedAt']) <= micros(SELECTED), 'Invalid clock bounds')
                hits[mid].update(parsedDateTime=clock['parsedDateTime'],statsDateTime=clock['statsDateTime'],
                                 statsDelaySeconds=clock['statsDateTime']-CUTOFF,receiptSha256=clock['receiptSha256'])
        exclusions[target] = dict(requiredPair=key, matches=hits, eligible=0)
    return dict(lookbackHours=48, explorerFetchedAt=receipt['fetchedAt'], rowsReviewed=48,
                captainsModeWithSeries=len(pool), checks=exclusions)


def build(provider=Path('../dotaanalitic/.tools')):
    parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json',PARENT)
    scope = read_pinned(EVIDENCE / 's3-04-h3-ewc-1118590-scope.json',read_pinned(*SOURCES)['scopeSha256'])
    pc2 = packet(PC2)
    sources = load_sources()
    archive = index(sources['history']['maps'])
    name = 's3-04-h3-dreamleague29-validation-extension.json'
    blocked, keys = other_windows(sources,read_pinned(EVIDENCE / name,read_pinned(*MANIFEST)['receipts'][name]))
    require(not set(IDS).intersection(blocked) and not {series_key(SID),'opendota:'+SID}.intersection(keys)
            and not any(r['matchId'] in IDS or r['seriesKey']==series_key(SID) for r in parent['rows']),
            'Existing target or wrong window')
    exposure = read_pinned(Path('.tools/h3-1win-exposure-r1/after.json'),
                           '5afc45544c7ae40f861028066cddcfa8d1e60237a682906dd368ab9d6d611241')
    known = exposure['inventory']
    targets = confirm_targets(provider,archive,pc2,scope)
    pairs = screen(provider,archive,parent)
    used = {**{mid:SID for mid in IDS}, **{mid:m['seriesId'] for r in pairs['checks'].values()
                                          for mid,m in r['matches'].items()},
            **{mid:sid for sid,ids in scope['history'].items() for mid in ids}}
    require(digest(''.join(exposure['revisions']).encode()) == parent['guard']['revisionListSha256']
            and set(used) <= set(known['mapIds']) and set(used.values()) <= set(known['openDotaSeriesIds']),
            'Missing prior exposure')
    recovered = recover(provider,targets,pc2,scope)
    return dict(format='h3-ewc-1119295-readiness-v1',scope=parent['scope'],seriesId=SID,mapIds=IDS,
                cutoffAt=pc2['commonCutoffAt'],selectedAt=SELECTED, observedBuilds=dict.fromkeys(IDS,BUILD),
                inputs=dict(parent=PARENT, priorHistory=HISTORY_SHA, verifiedHistory=VERIFIED[1],
                            targetReview=PC2, pilot=PILOT, earlier=EARLIER, scan=SCAN,
                            control=digest(CONTROL.read_bytes()), registryRevisionList=parent['guard']['revisionListSha256'],
                            headers={k:p[1] for k,p in {**REPLAYS,**PREVIOUS}.items()}),
                h2=recovered, h2MapsReady=2, h3NecessaryPairCheck=pairs, h3MapsReady=0,
                status='deferred_missing_timely_same_build_ally_history', calibrationMapsAdded=0,
                verifiedCommon=parent['verifiedCommon'], remainingMaps=parent['remainingMaps'],
                historyAvailability=parent['historyAvailability'], independentDisposition='excluded_as_previously_exposed',
                trainingPerformed=False, scoringPerformed=False, deployable=False, independentEvaluation=False,
                targetOutcomesIncluded=False, frozenH2Changed=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(status=result['status'],sha256=fingerprint(result))))
