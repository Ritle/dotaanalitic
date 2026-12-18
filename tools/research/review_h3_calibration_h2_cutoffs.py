"""Trace H2 cutoffs for the effective 42-map H3 calibration. Read only historical inputs."""
import argparse
import base64
from collections import Counter, defaultdict
from io import BytesIO
from math import log, log1p
from statistics import median
import json
from pathlib import Path
from zipfile import ZipFile

from audit_h3_expansion import PINS, digest, index, load_sources
from build_h3_development_tables import BASE_FEATURES, DAY_US, EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
import review_h3_1win_pair_proof as effective
import review_h3_ewc_1118459 as mixed
import review_h3_ewc_1118590 as supplemental
import review_h3_ewc_openers as openers
import review_h3_ewc_transfer as transfer
from review_h3_late_pilot_builds import read_pinned
import review_h3_ti_feature_check as check
import review_h3_tier1_calibration as tier


REPORT_SHA = 'c2ab4563ab134404796bdcbadd5da29fffac27444ac2160834b85e6c3b3b5abc'
PC1_PAIR = '1118668'


def lineage():
    """A row belongs to its admitting revision even when two H2 numbers happen to match R2."""
    active = effective.effective_calibration()
    fourth = read_pinned(EVIDENCE/'s3-04-h3-ewc-openers-calibration.json', openers.REPORT_SHA)
    third = read_pinned(*openers.PARENT)
    second = read_pinned(*mixed.PRIOR)
    first = read_pinned(EVIDENCE/tier.PARENT, second['inputs']['parent'])
    original = read_pinned(*transfer.PRIOR)
    previous = index(original['rows'])
    require(len(previous)==16 and first['inputs'][transfer.PRIOR[0].name]==transfer.PRIOR[1],
            'Unknown starting cohort')
    revisions = [first,second,third,fourth,active]
    for n,revision in zip((28,36,38,40,42),revisions,strict=True):
        current = index(revision['rows'])
        added = revision['addedCalibrationMapIds']
        require(len(current)==n and len(added)==n-len(previous) and set(added)==current.keys()-previous.keys()
                and all(current[k]==row for k,row in previous.items())
                and not any(revision[k] for k in ('targetOutcomesIncluded','trainingPerformed',
                                                   'independentEvaluation','deployable')), 'Calibration lineage changed')
        previous = current
    parents = [read_pinned(*tier.MANIFEST)['receipts'][tier.PARENT],tier.REPORT_SHA,
               mixed.REPORT_SHA,openers.REPORT_SHA]
    require([r['inputs']['parent'] for r in revisions[1:]]==parents
            and tuple(active['featureOrder']['H2'])==BASE_FEATURES
            and active['verifiedCommon']==dict(maps=42,wholeSeries=21), 'Wrong H2 revision')
    return previous, revisions


def group_rows(rows):
    groups = defaultdict(list)
    for mid,r in sorted(rows.items(),key=lambda item:micros(item[1]['startedAt'])):
        provider,sid = json.loads(r['seriesKey'])
        require(provider=='opendota' and sid.isdecimal() and sid!='1120991' and r['window']=='calibration'
                and mid==r['matchId']
                and r['teamASide'] in ('radiant','dire') and len(r['inputs'])==14, 'Unexpected calibration row')
        groups[sid].append(mid)
    for ids in groups.values():
        opening = micros(rows[ids[0]]['startedAt'])
        require(len(ids)==2 and opening<micros(rows[ids[1]]['startedAt'])
                and all(int(rows[k]['featureHistoryCutoffAtUs'])==opening for k in ids), 'H3 cutoff or group changed')
    return dict(groups)


def origin(mid, r2, row):
    if mid not in r2:
        return 'absent'
    if not r2[mid]['pairedEligible']:
        return 'ineligible'
    return 'same_values' if same_inputs(row,r2[mid]['inputs']) else 'different_values'


def same_inputs(row, values):
    return set(values)==set(BASE_FEATURES) and all(check.close(row['inputs'][i],values[k])
                                                 for i,k in enumerate(BASE_FEATURES))


def hash_ids(ids):
    # These hashes were produced by canonicalContextJson on arrays of decimal strings.
    return digest(json.dumps(ids,separators=(',',':')).encode())


def check_ledger(pool, cutoff, excluded, expected, size):
    require(all(s<t for s,t in pool.values()), 'Invalid game interval')
    ordered = sorted((k for k,(_,t) in pool.items() if t<cutoff),key=lambda k:(pool[k][1],int(k)))
    require(not set(ordered).intersection(excluded) and len(ordered)==size and hash_ids(ordered)==expected,
            'Elo membership, order or cutoff differs')
    return ordered


def members(entries):
    require(sorted(p['slot'] for p in entries)==SLOTS and len({p['heroId'] for p in entries})==10
            and len({p['accountId'] for p in entries})==10
            and all(type(p['heroId']) is int and p['heroId']>0 and str(p['accountId']).isdecimal()
                    and 0<int(p['accountId'])<4294967295 for p in entries), 'Unverified lineup')
    return {(str(p['accountId']),p['heroId']) for p in entries}


def practice(history, bounds, heroes, target, side, cutoff):
    require(side in ('radiant','dire') and len(history)==len(set(history)), 'Wrong side or duplicate history')
    totals, used = Counter(), []
    chosen = members(target)
    for k in history:
        start, end = bounds[k]
        require(start<end<cutoff, 'Late practice history')
        if start<cutoff-90*DAY_US:
            continue
        overlap = chosen & heroes[k]
        if overlap:
            totals.update(overlap)
            used.append(k)
    counts = []
    for dire in (False,True):
        ps = [p for p in target if (p['slot']>=128)==dire]
        counts.append([totals[(str(p['accountId']),p['heroId'])] for p in sorted(ps,key=lambda p:int(p['accountId']))])
    return (counts if side=='radiant' else counts[::-1]),sorted(used,key=int)


def verify_recovered(mid, row, cutoff, packet, elo_ids, counts, used, source, control=None):
    if control is None:
        require(same_inputs(row,packet['inputs']), 'Inputs differ from recovery')
    else:
        require(source=='pc1' and 'inputs' not in packet and check.close(control,row['inputs'][0]),
                'Unexpected opener control')
    if source=='pc2':
        basis = packet['basis']
        require(counts==[basis['observedMapsOnHero'+side] for side in ('A','B')], 'PC2 practice counts differ')
        ratings = [basis['ratingsA'],basis['ratingsB']]
        sides = [list(zip(r,n,strict=True)) for r,n in zip(ratings,counts,strict=True)]
        values = check.h2_values(sides)
        require(all(check.close(a,b) for a,b in zip(row['inputs'][:2],values,strict=True)), 'PC2 formula differs')
    else:
        require(len(used)==packet['practiceMaps'] and hash_ids(used)==packet['practiceHistorySha256']
                and sum(n==0 for team in counts for n in team)==packet['zeroObservedPractice'],
                'PC1 practice ledger differs')
        a,b = (sum(log1p(n) for n in team)/5 for team in counts)
        require(check.close(a-b,row['inputs'][1]), 'PC1 practice delta differs')
    return dict(matchId=mid,source=source,cutoffAtUs=str(cutoff),eloHistoryMaps=len(elo_ids),
                practiceMaps=len(used),earlierSiblingMapsInElo=0,earlierSiblingMapsInPractice=0,
                changedAtSeriesCutoff=[],practiceEvidence='per_player_counts' if source=='pc2' else 'map_ids')


def eligible_pool(history):
    """Reconstruct V1 exclusions from identity evidence. Check each resulting ID sequence against its original hash."""
    snapshot = int(history['snapshotAtUs'])
    players, accounts, denied = defaultdict(set), defaultdict(set), set()
    for r in history['identities']:
        if any(r[k] and micros(r[k])>snapshot for k in ('fetchedAt','knownAt','eventAt')):
            continue
        acc, pid = r['externalAccountId'],r['playerId']
        if r['status']=='verified':
            accounts[pid].add(acc)
            if r['evidenceRef'] is not None:
                players[acc].add(pid)
        if r['status']=='rejected' and r['evidenceRef'] is not None:
            denied.add((pid,acc))
    def valid(p):
        pid, acc = check.player(p)
        return players[acc]=={pid} and accounts[pid]=={acc} and (pid,acc) not in denied
    invalid = {m['seriesKey'] for m in history['maps'] if int(m['startedAtUs'])<int(history['warmupFromAtUs'])
               or not all(valid(p) for side in check.SIDES for p in m[side])}
    return [m for m in history['maps'] if m['seriesKey'] not in invalid]


def decoded(data, pin):
    require(digest(data)==pin, 'Unexpected packet content')
    return json.loads(data)


def pc2_inputs(rows, groups, revisions):
    """Review transfers as data only. Do not execute code from the archive or consume target outcomes."""
    first,_,third,_,_ = revisions
    package = (tier.PC2/'handoff.zip').read_bytes()
    require(digest(package)==transfer.ARCHIVE==first['inputs']['handoff.zip'], 'PC2 archive changed')
    with ZipFile(BytesIO(package)) as archive:
        cap = decoded(archive.read('ewc/h2-private-local-capture-r1.json'),supplemental.CAPTURE)
        six = decoded(archive.read('ewc/paired-inputs-final.json'),first['inputs']['paired-inputs-final.json'])
    packet = read_pinned(*mixed.PAIR)
    files = {f['name']:f for f in packet['files']}
    def attachment(name, pin=None):
        f = files[name]
        return decoded(base64.b64decode(f['bytesBase64'],validate=True),pin or f['sha256'])
    pair = attachment('paired-inputs-final.json',mixed.PAIRED)
    require(third['inputs']['packet']==mixed.PAIR[1] and pair['removedTargetSeriesHistoryMaps']==1
            and pair['parentH2CaptureSha256']==six['captureSha256']==supplemental.CAPTURE
            and not cap['history']['syntheticOnly'] and not any(p['targetOutcomeIncluded'] or p['deployable']
                                                              for p in (six,pair)), 'Unexpected packet scope')
    targets = index(cap['targets'])
    pool = index(eligible_pool(cap['history']))
    heroes = {r['matchId']:members(r['members']) for r in cap['heroReceipts'] if r['matchId'] in pool}
    require(pool.keys()<=heroes.keys() and set(targets)==set(first['addedCalibrationMapIds']),
            'PC2 practice or target members missing')
    output = {}
    for batch,sids in ((six,transfer.SERIES),(pair,{mixed.SID})):
        vectors = index(batch['rows'])
        require(vectors.keys()=={k for sid in sids for k in groups[sid]}, 'Incomplete PC2 packet')
        for mid,vector in vectors.items():
            row, sid = rows[mid],vector['seriesId']
            ids = groups[sid]
            cutoff = micros(rows[ids[0]]['startedAt'])
            require(mid in ids and micros(vector['cutoffAt'])==cutoff and vector['teamASide']==row['teamASide']
                    and not vector['eligibilityReasons'], 'PC2 target mismatch')
            if sid==mixed.SID:
                require(set(ids)&pool.keys()=={ids[1]} and int(third['commonCutoffAtUs'])==cutoff,
                        'Unexpected sibling in original PC2 history')
                target = attachment('od-'+mid+'.json')['lineups']
            else:
                require(targets[mid]['seriesId']==sid and micros(targets[mid]['cutoffAt'])==cutoff,
                        'Wrong target clock')
                target = targets[mid]['members']
            scoped = [m for k,m in pool.items() if k not in ids]
            transfer.check_history(scoped,set(ids),{sid})
            bounds = {m['matchId']:(int(m['startedAtUs']),int(m['completedAtUs'])) for m in scoped}
            p = vector['provenance']
            require(p['playersMeetingMinimum']==10 and p['minimumPlayerMaps']>=5,'Insufficient history')
            ledger = check_ledger(bounds,cutoff,ids,p['eloHistoryIdsSha256'],p['historyMaps'])
            counts, used = practice(ledger,bounds,heroes,target,row['teamASide'],cutoff)
            proof = dict(inputs=vector['h2'],basis=vector['h2ReplayBasis'])
            output[mid] = verify_recovered(mid,row,cutoff,proof,ledger,counts,used,'pc2')
    return output


def opener_control(ids, cutoff, sources, base, bounds, heroes, ledger):
    """The opener report moved the two H2 values into the table. Check Elo against R2 independently."""
    second = ids[1]
    ratings,_,_,_ = check.snapshots(base,sources,target_ids={second})
    r2 = index(sources['h2']['rows'])[second]
    elo = ratings[second]
    check.node_call(check.BRIDGE,dict(history={},cases=[],
                                     snapshots=[dict(value=elo,sha256=r2['eloSnapshotSha256'])]))
    full = check.validate_elo(second,elo,bounds[second][0],bounds)
    require(set(ledger)=={k for k in full if bounds[k][1]<cutoff}, 'Opener history differs')
    accounts = {p['accountId'] for side in check.SIDES for p in elo[side]}
    for k in full-set(ledger):
        require(len(heroes[k])==10 and accounts.isdisjoint(a for a,_ in heroes[k]),
                'Intervening game could change player ratings')
    values = check.h2_values([[(p['rating'],0) for p in elo[s]] for s in check.SIDES])
    require(check.close(values[0],r2['eloLogit']), 'Invalid Elo control')
    return values[0],{s:{p['accountId'] for p in elo[s]} for s in check.SIDES}


def pc1_inputs(rows, groups, revisions, sources, base, bounds, ledger):
    _,second,_,fourth,active = revisions
    catalog = read_pinned(base/'.tools/s304-hero-dataset-r1/manifest.json',sources['h2']['manifestSha256'])
    def original(key):
        ref = catalog['inputs'][key]
        return read_pinned(base/ref['path'],ref['sha256'])
    receipts = index(original('capture')['heroes'])
    heroes = {k:{(str(p['account_id']),p['hero_id']) for p in r['receiptPlayers'] or []}
              for k,r in receipts.items()}
    additions = index(original('importPlan')['plan']['maps'])
    for k in sources['h2']['targetLedger']['addedHistoryOnlyIds']:
        heroes[k] = members(additions[k]['members'])
    extra = read_pinned(*supplemental.VERIFIED)
    transfer.check_history(extra['maps'],set(groups[supplemental.SID]),{supplemental.SID})
    additional = {m['matchId']:(int(m['startedAtUs']),int(m['completedAtUs'])) for m in extra['maps']}
    require(len(additional)==8 and additional.keys()==extra['heroes'].keys() and not additional.keys()&heroes.keys(),
            'Unexpected PC1 supplement')
    heroes.update({k:members(v) for k,v in extra['heroes'].items()})
    parent = index(sources['history']['maps'])
    pins = read_pinned(*tier.MANIFEST)['receipts']
    first_files = read_pinned(*openers.SOURCES)['receipts']
    patched = supplemental.read_packet()
    output = {}
    for sid,packet in ((PC1_PAIR,second['recoveredH2']), (openers.ACCEPT,fourth['recovered'][openers.ACCEPT]['h2']),
                       (supplemental.SID,active['recovered'])):
        ids = groups[sid]
        cutoff = micros(rows[ids[0]]['startedAt'])
        require(set(packet['rows'])==set(ids), 'Incomplete PC1 recovery')
        pool = {k:bounds[k] for k in ledger}
        if sid==supplemental.SID:
            require(int(active['commonCutoffAtUs'])==cutoff and active['inputs']['verifiedHistory']==supplemental.VERIFIED[1]
                    and len(active['addedCalibrationMapIds'])==2 and all(t<cutoff for _,t in additional.values()),
                    'Invalid extra history')
            pool.update(additional)
        else:
            require(packet['series']==sid and packet['sources']['manifest']==sources['h2']['manifestSha256'],
                    'Original H2 archive differs')
        control = None
        if sid==openers.ACCEPT:
            control, teams = opener_control(ids,cutoff,sources,base,bounds,heroes,
                                            {k for k,(_,end) in pool.items() if end<cutoff})
        for mid in ids:
            row,proof = rows[mid],packet['rows'][mid]
            if sid==supplemental.SID:
                target = patched['od-'+mid]['lineup']
                n = proof['after']['nRaw']
                require(proof['after']['playersMeetingMinimum']==10
                        and proof['before']['nRaw']+8==n, 'Wrong supplement count')
            else:
                require(int(proof['cutoffAtUs'])==cutoff and proof['teamASide']==row['teamASide']
                        and proof['minimumPlayerMaps']>=5, 'PC1 target mismatch')
                n = proof['historyMaps']
                name = 'opendota-'+mid+'.json'
                if sid==PC1_PAIR:
                    game = read_pinned(tier.CACHE/name,pins[name])
                elif mid==ids[0]:
                    game = read_pinned(openers.WORK/name,first_files[name])
                else:
                    game = openers.archive_game(parent[mid],base/'.tools')
                require(str(game['match_id'])==mid and str(game['series_id'])==sid,'Changed target')
                target = [dict(accountId=p['account_id'],slot=p['player_slot'],heroId=p['hero_id']) for p in game['players']]
            used_ids = check_ledger(pool,cutoff,ids,proof['eloHistorySha256'],n)
            counts, used = practice(used_ids,pool,heroes,target,row['teamASide'],cutoff)
            if control is not None:
                for side in check.SIDES:
                    radiant = (row['teamASide']=='radiant')==(side=='teamA')
                    require(teams[side]=={str(p['accountId']) for p in target if (p['slot']<128)==radiant},
                            'Opener control lineup changed')
            output[mid] = verify_recovered(mid,row,cutoff,proof,used_ids,counts,used,'pc1',control)
    return output


def original_inputs(rows, groups, sources, base, bounds, retained):
    ratings, practice_rows, audit, pins = check.snapshots(base,sources,target_ids=retained)
    raw = index(sources['history']['maps'])
    r2 = index(sources['h2']['rows'])
    output, checks, changes = {}, [], []
    for sid, ids in groups.items():
        if not retained.intersection(ids):
            continue
        require(set(ids)<=retained and {k for k,m in raw.items() if m['seriesId']==sid}==set(ids),
                'Partial R2 series')
        for mid in ids:
            row,source = rows[mid],r2[mid]
            start = bounds[mid][0]
            require(origin(mid,r2,row)=='same_values' and row['teamASide']==source['teamASide']
                    and row['startedAt']==source['startedAt'], 'Unmatched R2 row')
            draft = check.target_draft(mid,sid,source,raw[mid],start,target_ids=retained)
            now, opening, counts = check.baseline(mid,ids[0],source,draft,bounds,ratings,practice_rows,audit,
                                                 series=groups)
            checks.extend([dict(value=ratings[mid],sha256=source['eloSnapshotSha256']),
                           dict(value=practice_rows[mid],sha256=source['practiceSnapshotSha256'])])
            if mid!=ids[0]:
                changes.append([abs(v-w) for v,w in zip(now[0],opening[0],strict=True)])
            prior = set(ids)&set(ratings[mid]['history']['usedMatchIds'])
            confirmed = sum(raw[k]['knownAtUs'] is not None and int(raw[k]['knownAtUs'])<start
                            and int(raw[k]['fetchedAtUs'])<start for k in prior)
            output[mid] = dict(matchId=mid,source='r2',cutoffAtUs=str(start),practiceEvidence='map_ids',
                               siblingsVerifiedAsOf=confirmed,**counts)
    check.node_call(check.BRIDGE,dict(snapshots=checks,cases=[],history={}))
    # An already verified, later ID list supplies membership only. Always reapply each earlier cutoff.
    latest = max(retained,key=lambda k:bounds[k][0])
    ledger = ratings[latest]['history']['usedMatchIds']
    require(all(bounds[latest][0]>micros(v['startedAt']) for k,v in rows.items() if k not in retained),
            'Insufficient historical ledger')
    return output,ledger,pins,changes


def summarize(groups, details):
    tally = Counter()
    for ids in groups.values():
        require(len(ids)==2 and all(k in details for k in ids), 'Missing evidence')
        first, second = [details[k] for k in ids]
        require(first['source']==second['source'], 'Mixed H2 origins within one series')
        opening = first['startedAtUs']
        for k,r in zip(ids,(first,second),strict=True):
            require(r['matchId']==k and r['cutoffAtUs']==(r['startedAtUs'] if r['source']=='r2' else opening),
                    'Unverified H2 cutoff')
            tally[r['source']]+=1
    require(len(details)==sum(tally.values()), 'Unassigned map')
    return dict(byOrigin=dict(tally),idOverlap=dict(Counter(r['r2Status'] for r in details.values())),
                mapAndSeriesCutoffsDiffer=sum(r['cutoffAtUs']!=r['seriesStartUs'] for r in details.values()),
                changedAtOpening={k:sum(k in r['changedAtSeriesCutoff'] for r in details.values()) for k in BASE_FEATURES},
                siblingMapsVerifiedAsOf=sum(r.get('siblingsVerifiedAsOf',0) for r in details.values()))


def build(base=Path('../dotaanalitic')):
    rows, revisions = lineage()
    groups = group_rows(rows)
    sources = load_sources()
    require(digest(PINS.read_bytes())==revisions[0]['inputs'][PINS.name]
            and not sources['history']['syntheticOnly'], 'Wrong H2 base')
    bounds = {m['matchId']:(micros(m['startedAt']),micros(m['completedAt'])) for m in sources['meta']}
    recovered = transfer.SERIES | {PC1_PAIR,mixed.SID,openers.ACCEPT,supplemental.SID}
    retained = {k for s,ids in groups.items() if s not in recovered for k in ids}
    details, ledger, pins, changes = original_inputs(rows,groups,sources,base,bounds,retained)
    for packet in (pc1_inputs(rows,groups,revisions,sources,base,bounds,ledger),pc2_inputs(rows,groups,revisions)):
        require(details.keys().isdisjoint(packet), 'Duplicate recovery')
        details.update(packet)
    r2 = index(sources['h2']['rows'])
    for sid,ids in groups.items():
        for k in ids:
            details[k].update(seriesId=sid,startedAtUs=str(micros(rows[k]['startedAt'])),
                              seriesStartUs=rows[k]['featureHistoryCutoffAtUs'],r2Status=origin(k,r2,rows[k]))
    summary = summarize(groups,details)
    require(summary['byOrigin']==dict(r2=22,pc1=6,pc2=14) and len(groups)==21,
            'Recheck origin of all calibration rows')
    points = [v[0]*400/log(10) for v in changes]
    summary['originalSecondMaps'] = dict(count=len(changes),
                                        medianAbsoluteEloGapChange=round(median(points),3),
                                        maxAbsoluteEloGapChange=round(max(points),3))
    return dict(format='h3-calibration-h2-cutoffs-v1',scope='archived_development_inputs_only',
                inputs=dict(active=supplemental.REPORT_SHA,sourcePins=digest(PINS.read_bytes()),r2=pins,
                            pc2Archive=transfer.ARCHIVE,mixed=mixed.PAIR[1],verifiedExtra=supplemental.VERIFIED[1]),
                verifiedCommon=revisions[-1]['verifiedCommon'],remainingMaps=revisions[-1]['remainingMaps'],
                groups=groups,summary=summary,rows=details,historyAvailability='event_time_assumed',
                strictEligibleMaps=0,calibrationMapsAdded=0,targetLabelsUsed=False,trainingPerformed=False,
                scoringPerformed=False,independentEvaluation=False,deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base',type=Path,default=Path('../dotaanalitic'))
    parser.add_argument('--output',type=Path,required=True)
    args = parser.parse_args()
    report = build(args.base)
    require(fingerprint(report)==REPORT_SHA,'Calibration review changed')
    with args.output.open('xb') as f:
        f.write(canonical(report))
    print(json.dumps(dict(summary=report['summary'],sha256=REPORT_SHA)))
