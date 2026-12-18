"""Five archived TI drafts. Compare complete H2/H3 inputs without fitting or opening target labels."""
import argparse
import json
from math import isclose, isfinite, log, log1p
from pathlib import Path
import subprocess

from audit_h3_expansion import PINS, digest, index, load_sources
import build_h3_development_tables as tables
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from review_h3_late_pilot_builds import read_pinned
import review_h3_ti_build_sensitivity as screen


PARENT = Path('docs/evidence/s3-04-h3-ti-build-sensitivity.json')
BRIDGE = Path('tools/research/inspect-h3-ti-features.mts')
REPORT_SHA = '86940bc53418f717da24cba1b2db873bff9096c0c4d922fe5940bf2fb07a72ef'
TARGETS = {'1130950':['8948155771','8948244379'], '1130974':['8948311007','8948420293','8948533452']}
IDS = {mid for group in TARGETS.values() for mid in group}
SIDES = ('teamA','teamB')
RULES = ('exact','outsideUi')
EPS = 1e-12


def close(a, b):
    return isclose(a, b, abs_tol=EPS, rel_tol=0)


def player(p):
    return p['playerId'], p['accountId']


def h2_values(sides):
    """Reconstruct both deltas from five authenticated account ratings and hero counts per team."""
    require(len(sides)==2 and all(len(team)==5 for team in sides), 'Need two fives')
    def team_means(team):
        require(all(type(r) in (float,int) and isfinite(r) and type(n) is int and n >= 0
                    for r,n in team), 'Invalid rating or experience')
        return [sum(r for r,_ in team)/5, sum(log1p(n) for _,n in team)/5]
    a, b = map(team_means, sides)
    return [log(10)*(a[0]-b[0])/400, a[1]-b[1]]


def history_window(ids, bounds, cutoff):
    require(len(ids)==len(set(ids)), 'Duplicate practice map')
    return {k for k in ids if cutoff - 90*tables.DAY_US <= bounds[k][0] < bounds[k][1] < cutoff}


def snapshots(base, sources, *, target_ids=IDS):
    h2 = sources['h2']
    manifest = read_pinned(base/'.tools/s304-hero-dataset-r1/manifest.json', h2['manifestSha256'])
    pins = {k:manifest['inputs'][k] for k in ('dataset','audit','metadata')}
    pins['features'] = h2['artifacts']['features']
    require(pins['metadata'] == json.loads(PINS.read_bytes())['meta']
            and tuple(h2['featureOrder'])==tables.BASE_FEATURES and not h2['independentTest']
            and not h2['syntheticOnly'] and not h2['deployable'], 'Invalid H2 scope')
    def rows(key):
        ref = pins[key]
        return index(read_pinned(base/ref['path'],ref['sha256'])['rows'])
    # The R2 archive also has a label section. Only feature snapshots from rows are projected.
    ratings = {k:r['featureSnapshot']['elo'] for k,r in rows('dataset').items() if k in target_ids}
    practice = {k:r['feature'] for k,r in rows('features').items() if k in target_ids}
    audit = {k:r for k,r in rows('audit').items() if k in target_ids}
    proofs = {k:r['sha256'] for k,r in pins.items()}
    return ratings, practice, audit, dict(manifest=h2['manifestSha256'], **proofs)


def validate_elo(mid, elo, cutoff, bounds):
    policy = elo['policy']
    require(elo['status']=='ready' and not elo['syntheticOnly'] and not elo['deployable']
            and policy['scale']==400 and policy['minCompletedProMapsPerPlayer']==5
            and elo['scenario']['targetMatchId']==mid and int(elo['scenario']['cutoffAtUs'])==cutoff,
            'Invalid Elo snapshot or cutoff')
    used = elo['history']['usedMatchIds']
    require(len(set(used))==len(used) and mid not in used
            and all(bounds[k][0] < bounds[k][1] < cutoff for k in used), 'Late or duplicate Elo history')
    require(all(p['maps']>=5 and p['identityProofIds'] and p['reason'] is None
                for side in SIDES for p in elo[side]), 'Unverified or insufficient Elo history')
    return set(used)


def baseline(mid, first, row, draft, bounds, ratings, practice, audit, *, series=TARGETS):
    start, boundary = bounds[mid][0], bounds[first][0]
    elo, opening, practice_row, review = ratings[mid], ratings[first], practice[mid], audit[mid]
    used = validate_elo(mid,elo,start,bounds)
    initial = validate_elo(first,opening,boundary,bounds)
    require(initial=={k for k in used if bounds[k][1]<boundary}, 'Changed H2 history')
    require(practice_row['status']=='computed_research_only' and not practice_row['syntheticOnly']
            and practice_row['scenario']['targetMatchId']==mid and int(practice_row['scenario']['cutoffAtUs'])==start
            and int(review['cutoffAtUs'])==start and review['seriesKey']==row['seriesKey']
            and practice_row['scenario']['heroBasis']=='reconstructed_final_receipt'
            and practice_row['window']==dict(fromAtUs=str(start-90*tables.DAY_US),untilAtUs=str(start)),
            'Practice snapshot differs')
    players = {player(p):p for p in review['players']}
    require(len(review['players'])==len(players)==len({p[0] for p in players})==len({p[1] for p in players})==10
            and sorted(p['slot'] for p in players.values())==tables.SLOTS
            and {p['slot']:p['heroId'] for p in players.values()}==draft, 'Unverified player draft')
    current, frozen, history = [], [], set()
    for side in SIDES:
        radiant = (row['teamASide']=='radiant') if side=='teamA' else (row['teamASide']=='dire')
        ids = {player(p) for p in players.values() if (p['slot']<128)==radiant}
        require(len(ids)==5 and all(len(t[side])==5 and {player(p) for p in t[side]}==ids
                                   for t in (elo,opening,practice_row)), 'Lineup or side changed')
        now, before = [], []
        for p in practice_row[side]:
            key = player(p)
            a = players[key]
            require(p['heroId']==a['heroId'] and set(a['priorMatchIds'])<=used, 'Unbound hero practice')
            observed = history_window(a['priorMatchIds'],bounds,start)
            at_open = history_window(a['priorMatchIds'],bounds,boundary)
            require(at_open<=initial and observed==set(p['matchIds'])==set(a['recentMatchIds'])
                    and len(observed)==len(p['matchIds'])==p['nRaw'] and close(log1p(len(observed)),p['log1pCount']),
                    'Inconsistent 90-day practice')
            history.update(observed)
            now.append((next(x['rating'] for x in elo[side] if player(x)==key), len(observed)))
            before.append((next(x['rating'] for x in opening[side] if player(x)==key), len(at_open)))
        current.append(now)
        frozen.append(before)
    values, series_values = h2_values(current), h2_values(frozen)
    require(set(practice_row['history']['usedMatchIds'])==history and close(values[1],practice_row['feature'])
            and close(values[0], row['eloLogit']) and set(row['inputs'])==set(tables.BASE_FEATURES)
            and all(close(v,row['inputs'][k]) for k,v in zip(tables.BASE_FEATURES,values,strict=True)),
            'Frozen H2 values differ')
    group = set(series[json.loads(row['seriesKey'])[1]])
    require({first,mid}<=group and boundary==min(bounds[k][0] for k in group), 'Wrong opening cutoff')
    require(initial.isdisjoint(group) and (used & group)=={k for k in group if bounds[k][1]<start},
            'Inconsistent earlier series maps')
    summary = dict(eloHistoryMaps=len(used), minPlayerMaps=min(p['maps'] for s in SIDES for p in elo[s]),
                   practiceMaps=len(history), playersWithPractice=sum(n>0 for team in current for _,n in team),
                   earlierSiblingMapsInElo=len(used & group), earlierSiblingMapsInPractice=len(history & group),
                   otherSeriesMapsSinceOpening=len(used - initial - group),
                   changedAtSeriesCutoff=[k for k,v,f in zip(tables.BASE_FEATURES,values,series_values,strict=True)
                                          if not close(v,f)])
    # Keep the original forward bytes after parity, including floating-point rounding in JS.
    original = [row['inputs'][k] for k in tables.BASE_FEATURES]
    return (original,h2_values(current[::-1])), (original if first==mid else series_values,
                                               h2_values(frozen[::-1])), summary


def target_draft(mid, sid, row, raw, start, *, target_ids=IDS):
    require(mid in target_ids and row['matchId']==raw['matchId']==mid and row['pairedEligible'] is True
            and row['baselineEligible'] is True and row['nominalWindow']=='calibration'
            and json.loads(row['seriesKey'])==['opendota',sid] and raw['seriesId']==sid
            and row['teamASide'] in ('radiant','dire') and raw['isPro'] is True
            and tables.micros(row['startedAt'])==start==int(raw['startedAtUs']), 'Target binding differs')
    # Never project a result, duration or kill count from a target.
    draft = {p['slot']:p['heroId'] for p in raw['players']}
    require(len(raw['players'])==10 and sorted(draft)==tables.SLOTS and len(set(draft.values()))==10
            and all(type(h) is int and h>0 for h in draft.values()), 'Invalid target slots or heroes')
    return draft


def eligible(mid, cutoff, start, parent, raw, rule):
    current = parent['series'][raw[mid]['seriesId']]['maps'][mid]
    ids = []
    for key, proof in parent['knownTimelyTi'].items():
        game = raw[key]
        require(key not in IDS and key==game['matchId'] and game['isPro'] is True
                and game['seriesId']==proof['seriesId'] and game['seriesId'] not in TARGETS,
                'Invalid or overlapping history')
        if not start-90*tables.DAY_US <= int(game['startedAtUs']) < int(game['completedAtUs']) < cutoff:
            continue
        if not screen.processed_before(proof,cutoff):
            continue
        require(int(game['completedAtUs']) <= min(proof['parsedDateTime'],proof['statsDateTime'])*10**6
                and max(proof['parsedDateTime'],proof['statsDateTime'])*10**6 <= tables.micros(proof['fetchedAt']),
                'Inconsistent processing times')
        if screen.matches(rule,proof['build'],current['build'],parent['clients'],cutoff):
            ids.append(key)
    require(sorted(ids)==current['policies'][rule]['historyIds'], 'Different TI donors')
    return sorted(ids)


def verify_swap(normal, reverse, order):
    require(len(normal)==len(reverse)==len(order), 'Feature shape changed')
    for key, a, b in zip(order,normal,reverse,strict=True):
        if a is None and b is None:
            continue
        require(all(type(v) in (float,int) and isfinite(v) for v in (a,b)) and close(a,-b),
                f'Invalid swapped feature {key}')


def node_call(path, data):
    output = subprocess.run(['node','--disable-warning=ExperimentalWarning','--experimental-strip-types',str(path)],
                            input=canonical(data),capture_output=True,timeout=60,check=True)
    return json.loads(output.stdout)


def materialize(cases, history, snapshots, rows):
    controls = node_call(BRIDGE,dict(cases=cases,history=history,snapshots=snapshots))
    orders = [*tables.BASE_FEATURES,*controls['order'],*tables.PROFILE_ORDER]
    require(len(orders)==len(set(orders))==14, 'Feature schema changed')
    results = {}
    for case, values in zip(cases,controls['rows'],strict=True):
        require(case['matchId']==values['matchId'], 'Diagnostic reordered')
        results.setdefault(case['matchId'],[]).append(values)
    # Reuse the complete-row development builder independently for both orientations.
    tables_by_side = []
    for orientation in (0,1):
        selections = [rows[mid]['inputs'][orientation] for mid in sorted(rows)]
        result = node_call(tables.BRIDGE,dict(history=history,common=selections,h2Order=tables.BASE_FEATURES,
                                               profileOrder=tables.PROFILE_ORDER))
        require(result['orders']['H3WithProfiles']==orders, 'Development order differs')
        tables_by_side.append(index(result['rows']))
    for mid,row in rows.items():
        row['policies'] = {}
        for i,rule in enumerate(RULES):
            normal, reverse = results[mid][2*i:2*i+2]
            counts = normal['coverage']
            require(reverse['coverage']==dict(counts,alliesA=counts['alliesB'],alliesB=counts['alliesA']),
                    'Coverage changed under reversal')
            pair = [[*r['h2'],*context['inputs'],*r['profiles']]
                    for r,context in zip(row['inputs'],(normal,reverse),strict=True)]
            verify_swap(*pair,orders)
            locked = [[*h2,*v[2:]] for h2,v in zip(row['opening'],pair,strict=True)]
            verify_swap(*locked,orders)
            missing = [k for k,v in zip(orders,pair[0],strict=True) if v is None]
            require((not missing)==row['expected'][rule], 'Coverage and materialized inputs disagree')
            if rule=='outsideUi':
                for table, vector, ctx in zip(tables_by_side,pair,(normal,reverse),strict=True):
                    require(table[mid]['inputs']==vector and table[mid]['historyCoverage']==ctx['coverage'],
                            'Complete development row mismatch')
            row['policies'][rule] = dict(coverage=counts,missing=missing,
                                         inputSha256=fingerprint(pair[0]),openingInputSha256=fingerprint(locked[0]))
        for field in ('inputs','opening','expected'):
            del row[field]
    return orders


def build(base=Path('../dotaanalitic')):
    parent = read_pinned(PARENT,screen.REPORT_SHA)
    require(parent['policies']['outsideUi']['seriesIds']==list(TARGETS)
            and parent['inputs']['priorInputs']['sourcePins']==digest(PINS.read_bytes()),
            'Scope or H3 source pins changed')
    sources = load_sources()
    ratings, practice, audit, pins = snapshots(base,sources)
    raw, h2, meta = (index(t) for t in (sources['history']['maps'],sources['h2']['rows'],sources['meta']))
    bounds = {k:(tables.micros(v['startedAt']),tables.micros(v['completedAt'])) for k,v in meta.items()}
    names = {p['name']:p['id'] for k,cat in sources.items() if k.startswith('cat-') for p in cat.values()}
    data = screen.files_for(None,'6903',{})
    require(digest(data['npc_heroes.txt'])==parent['clients']['6903']['hero'], 'Changed client')
    profiles = {'6903':screen.client_profiles(data['npc_heroes.txt'].decode('utf-8-sig'),names)}
    refs = [(tables.micros(r['commit']['committer']['date']),r['sha']) for r in sources['refs']]
    checks, cases, rows, history = [], [], {}, {}
    for sid, ids in TARGETS.items():
        series = parent['series'][sid]
        cutoff = bounds[ids[0]][0]
        require(series['mapIds']==ids and int(series['cutoffAtUs'])==cutoff and
                {k for k,v in meta.items() if v['sourceSeriesId']==sid}==set(ids), 'Incomplete BO3')
        for mid in ids:
            row, entry = h2[mid], series['maps'][mid]
            start = bounds[mid][0]
            require(entry['build']=='6903' and entry['profileVerified'] and mid in parent['targetReplayHeaders'],
                    'Missing build or profile')
            require(raw[mid]['canonicalPatchId'] is None and raw[mid]['knownAtUs'] is None
                    and int(raw[mid]['fetchedAtUs'])>=start, 'Reassess strict patch and availability evidence')
            draft = target_draft(mid,sid,row,raw[mid],start)
            values, opening, summary = baseline(mid,ids[0],row,draft,bounds,ratings,practice,audit)
            checks.extend([dict(value=ratings[mid],sha256=row['eloSnapshotSha256']),
                           dict(value=practice[mid],sha256=row['practiceSnapshotSha256'])])
            ref = next(sha for at,sha in refs if at<start)
            sides = [sorted(h for slot,h in draft.items() if (slot>=128)==dire) for dire in (False,True)]
            if row['teamASide']=='dire':
                sides.reverse()
            donors = {r:eligible(mid,cutoff,start,parent,raw,r) for r in RULES}
            for k in donors['outsideUi']:
                history[k] = tables.project_history(raw[k])
            require(set(donors['exact'])<=set(donors['outsideUi']), 'Different exact donors')
            inputs = []
            for n,(a,b) in enumerate((sides,sides[::-1])):
                features = tables.profile_values(profiles,'6903',[a,b],sources['cat-'+ref])
                require(features is not None, 'Profile unavailable')
                side = row['teamASide'] if n==0 else ('dire' if row['teamASide']=='radiant' else 'radiant')
                inputs.append(dict(matchId=mid,seriesKey=row['seriesKey'],window=row['nominalWindow'],
                                   startedAt=row['startedAt'],teamASide=side,serverBuild='6903',
                                   featureHistoryCutoffAtUs=str(cutoff),catalogueRevision=ref,teamA=a,teamB=b,
                                   historyIds=donors['outsideUi'],h2=values[n],profiles=features))
            for rule in RULES:
                cases.extend(dict(matchId=mid,historyIds=donors[rule],a=a,b=b) for a,b in (sides,sides[::-1]))
            siblings = set(ids) & set(ratings[mid]['history']['usedMatchIds'])
            confirmed = sum(raw[k]['knownAtUs'] is not None and int(raw[k]['knownAtUs'])<start
                            and int(raw[k]['fetchedAtUs'])<start for k in siblings)
            rows[mid] = dict(seriesId=sid,teamASide=row['teamASide'],startedAtUs=str(start),cutoffAtUs=str(cutoff),
                             catalogueRevision=ref,h2=summary,siblingMapsVerifiedAsOf=confirmed,inputs=inputs,
                             opening=opening, expected={r:entry['policies'][r]['covered'] for r in RULES})
    require(len(history)==6 and set(history).isdisjoint(IDS), 'Different draft history')
    orders = materialize(cases,history,checks,rows)
    counts = {}
    for rule in RULES:
        complete = {mid for mid,r in rows.items() if not r['policies'][rule]['missing']}
        whole = [sid for sid,ids in TARGETS.items() if set(ids)<=complete]
        counts[rule] = dict(completeMaps=len(complete),wholeMaps=sum(len(TARGETS[s]) for s in whole),seriesIds=whole)
    code = [BRIDGE,tables.BRIDGE,tables.BRIDGE.with_name('draft-hero-context-feature.mts'),
            Path('packages/analytics/dist/hero-pairs.js'),Path('packages/db/dist/temporal.js')]
    return dict(format='h3-ti-feature-check-v1',scope='archived_development_inputs_only',
                inputs=dict(parent=screen.REPORT_SHA,snapshots=pins,code={p.name:digest(p.read_bytes()) for p in code}),
                series=TARGETS,featureOrder=orders,rows=rows,policies=counts,swappedInputsVerified=True,
                historyMaps=len(history),h2SnapshotHashesVerified=len(checks),swapTolerance=EPS,
                changedAtSeriesCutoff=sum(bool(r['h2']['changedAtSeriesCutoff']) for r in rows.values()),
                verifiedCommon=parent['verifiedCommon'],calibrationMapsAdded=0,strictEligibleMaps=0,
                strictBlockers=['TARGET_PATCH_UNKNOWN','TARGET_DRAFT_RECONSTRUCTED','NO_TARGET_AS_OF_PROOF'],
                targetLabelsUsed=False,
                trainingPerformed=False,scoringPerformed=False,independentEvaluation=False,deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--base', type=Path, default=Path('../dotaanalitic'), help='Root of the original H2 archive')
    args = parser.parse_args()
    report = build(args.base)
    require(fingerprint(report)==REPORT_SHA, 'Changed TI input audit')
    with args.output.open('xb') as stream:
        stream.write(canonical(report))
    print(json.dumps(dict(policies=report['policies'],sha256=REPORT_SHA)))
