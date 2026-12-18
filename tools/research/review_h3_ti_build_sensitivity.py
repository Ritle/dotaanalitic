"""Frozen TI diagnostic. Does matching client data recover complete calibration series?"""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, digest, index, load_sources
from audit_h3_training_profiles import client_profiles
from build_h3_development_tables import DAY_US, micros, profile_values
from collect_h3_replay_batch import Collection, canonical, digest as fingerprint, locked, require
import h3_calibration_sources as evidence
from h3_discovery_profiles import CLIENT, TRACKER, archive
import review_h3_ti_1130710_history as prior
from review_h3_1win_calibration import memberships, protected_splits
from review_h3_1win_clock_screen import check_draft
from review_h3_dreamleague_6791 import verify_client
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_late_pilot_builds import read_pinned
import review_h3_ti_1130669 as client_6902
import review_h3_ti_1130974 as client_6903
from review_h3_ti_calibration import ARCHIVES, LEAGUE, replay_checks, revision_hint
from review_h3_tier1_calibration import series_key

WORK = Path('.tools/h3-ti-build-sensitivity')
VPS = Path('.tools/h3-ti-calibration-vps')
POLICIES = ('exact','index','outsideUi','scripts','hero')
PC2 = '7e17e2df06a7ccc6bde0b7ceb2df75ab511adbf9205cd54c4c0070116e2986ce'
REPORT_SHA = '0128d1816006a5761778213e5af1380bacbd1c1ad2344318665cf98945435c1a'
LOCAL = {'6902':(Path('.tools/h3-ti-1130669'),client_6902.PROFILE_FILES),
         '6903':(Path('.tools/h3-ti-1130974'),client_6903.PROFILE_FILES)}
REMOTE = {
    '6901': {
        'steam.inf': 'f09520bbd5482fb73f91e3a272346c7c68aa8edb865e02aeba433f11ed1af22f',
        'pak01_dir.txt': 'aeb71f6bc3200e4c40f908c857550be02f2d83eaf934e204788d2911f1bba55a',
        'npc_heroes.txt': '03375c615ae05cc71ffedf3a9df407ba9925d31d42d864e6e449423bccad1b6f',
    },
    '6907': {
        'steam.inf': '59d6fea3f8e859c96ea6e1f9e669e051c7d29bd1635bfed348a2edf1c336c785',
        'pak01_dir.txt': '03ca4a08f4ba122c14adffa155b74aa5c119a116eaedc491744ddadb299a45ee',
        'npc_heroes.txt': '03375c615ae05cc71ffedf3a9df407ba9925d31d42d864e6e449423bccad1b6f',
    },
    '6908': {
        'steam.inf': '25317c7adec969ff5aad28fef7fcfabc0fd1fcd54239214cead1c6e78d339b78',
        'pak01_dir.txt': '2cb30df814ed0e56a058e965fbae6aabbd0cecde881e02b9c43edfd2fd44c49a',
        'npc_heroes.txt': '03375c615ae05cc71ffedf3a9df407ba9925d31d42d864e6e449423bccad1b6f',
    },
    '6909': {
        'steam.inf': '8e8af2cc8a1dfa0468eea1e2aef5452881e57f693f19f299d8a29f36d1e26c9d',
        'pak01_dir.txt': '76b58b3b5c7e0debc803cfc9290f12b601322ca8c2314a1f1e1c594f15d49fab',
        'npc_heroes.txt': '03375c615ae05cc71ffedf3a9df407ba9925d31d42d864e6e449423bccad1b6f',
    },
}
CLOCK_DIRS = {'8944525313':'1130312', '8944570404':'1130312', '8946228708':'1130625',
              '8946285985':'1130669', '8946337070':'1130625', '8948094346':'1130974',
              '8955653541':'1132343', '8957364447':'1132426'}


def summarize_index(raw):
    """Compare VPK path/CRC/size records. Only three explicit UI path types may be ignored."""
    entries, ui, scripts = set(), {}, {}
    remaining = sha256()
    for line in raw.splitlines():
        path, sep, values = line.rpartition(b' CRC:')
        require(sep and path and path not in entries and b'..' not in path.split(b'/')
                and re.fullmatch(rb'[0-9a-fA-F]+ size:[0-9]+', values), 'Invalid or duplicate VPK record')
        entries.add(path)
        if ((path.startswith(b'panorama/layout/') and path.endswith(b'.vxml_c'))
                or (path.startswith(b'panorama/styles/') and path.endswith(b'.vcss_c'))
                or (path.startswith(b'resource/localization/') and path.endswith(b'.txt'))):
            ui[path.decode()] = values.decode()
        else:
            remaining.update(line + b'\n')
        if path.startswith(b'scripts/'):
            scripts[path.decode()] = values.decode()
    require('scripts/npc/npc_heroes.txt' in scripts, 'Absent hero resource')
    return dict(index=digest(raw), entries=len(entries), outsideUi=remaining.hexdigest(),
                scripts=fingerprint(scripts), scriptEntries=len(scripts), uiRows=ui, scriptRows=scripts)


def files_for(cache, build, refs):
    names = ('steam.inf','pak01_dir.txt','npc_heroes.txt')
    if build in LOCAL:
        directory, pins = LOCAL[build]
        data = {n:(directory/n).read_bytes() for n in names}
    else:
        pins, data = REMOTE[build], {}
        for name in names:
            repo, key, path = ((CLIENT,'dotabuff','dota/scripts/npc') if name == 'npc_heroes.txt'
                               else (TRACKER,'steamTracking','game/dota'))
            revision = refs[key]['revision']
            require(re.fullmatch('[a-f0-9]{40}', revision), 'Invalid archive revision')
            url = f'https://raw.githubusercontent.com/{repo}/{revision}/{path}/{name}'
            data[name] = archive(cache, url, (48 if name == 'pak01_dir.txt' else 2)*1024**2, {})
    require(all(digest(raw) == pins[n] for n,raw in data.items()), 'Changed client resources')
    return data


def changed(left, right):
    return sorted(k for k in left.keys() | right.keys() if left.get(k) != right.get(k))


def client_inventory(cache, sources):
    names = {v['name']:v['id'] for k,table in sources.items() if k.startswith('cat-') for v in table.values()}
    profiles, evidence_by_build, transitions = {}, {}, []
    previous = None
    for build in sorted(LOCAL.keys() | REMOTE.keys()):
        refs = revision_hint(VPS, build)
        data = files_for(cache, build, refs)
        heroes = data['npc_heroes.txt']
        resource = verify_client(data['steam.inf'], data['pak01_dir.txt'], heroes, build=build)
        profiles[build] = client_profiles(heroes.decode('utf-8-sig'), names)
        proof = summarize_index(data['pak01_dir.txt'])
        ui, scripts = proof.pop('uiRows'), proof.pop('scriptRows')
        proof.update(hero=resource['sha256'], steamInf=digest(data['steam.inf']), revisions=refs,
                     readyAtUs=max(micros(refs[k]['recordedAt']) for k in ('steamTracking','dotabuff')))
        if previous:
            older, last_ui, last_scripts = previous
            same = proof['outsideUi'] == evidence_by_build[older]['outsideUi']
            transitions.append(dict(builds=[older,build], outsideUiIdentical=same,
                                    uiOnlyChanges=changed(last_ui, ui) if same else None,
                                    scriptChanges=changed(last_scripts, scripts)))
        previous = build, ui, scripts
        evidence_by_build[build] = proof
    return evidence_by_build, profiles, transitions


def matches(rule, before, current, proofs, cutoff):
    if not before or not current or before not in proofs or current not in proofs:
        return False
    a, b = proofs[before], proofs[current]
    if any(v['readyAtUs'] >= cutoff or not v.get('hero') for v in (a,b)):
        return False
    if rule == 'exact':
        return before == current
    return a['hero'] == b['hero'] and bool(a.get(rule)) and a[rule] == b.get(rule)


def dependencies(rows, maps, policy):
    """Recheck a complete candidate after dropping one historical map or series at a time."""
    history = {mid:row['policies'][policy]['historyIds'] for mid,row in rows.items()}
    donors = sorted({k for ids in history.values() for k in ids})
    series = sorted({maps[k]['seriesId'] for k in donors})

    def loses_coverage(removed):
        return any(not coverage([maps[k] for k in ids if k not in removed], maps[mid])['covered']
                   for mid,ids in history.items())

    return dict(historyMaps=len(donors), historySeries=len(series),
                essentialMaps=[k for k in donors if loses_coverage({k})],
                essentialSeries=[s for s in series if loses_coverage({k for k in donors if maps[k]['seriesId']==s})])


def assess(sid, ids, maps, builds, clocks, proofs, valid_profiles):
    require(len(ids) in (2,3) and len(ids) == len(set(ids)) and
            {k for k,m in maps.items() if m['seriesId'] == sid} == set(ids)
            and all(int(maps[a]['completedAtUs']) < int(maps[b]['startedAtUs']) for a,b in zip(ids,ids[1:])),
            'Partial or unordered BO3')
    cutoff = int(maps[ids[0]]['startedAtUs'])
    ready, counts = [], Counter()
    for mid, m in maps.items():
        end = int(m['completedAtUs'])
        if m['seriesId'] == sid or not cutoff - 90*DAY_US <= int(m['startedAtUs']) < end < cutoff:
            continue
        clock = clocks.get(mid)
        if not clock or not clock.get('fetchedAt'):
            counts['missingClock'] += 1
        elif not processed_before(clock, cutoff):
            counts['late'] += 1
        elif not builds.get(mid):
            counts['unknownBuild'] += 1
        else:
            require(end <= min(clock['parsedDateTime'],clock['statsDateTime'])*10**6
                    and max(clock['parsedDateTime'],clock['statsDateTime'])*10**6 <= micros(clock['fetchedAt']),
                    'Inconsistent processing receipt')
            ready.append(mid)
    rows = {}
    for mid in ids:
        current, game = builds.get(mid), maps[mid]
        outcomes = {}
        for policy in POLICIES:
            selected = sorted(k for k in ready
                              if int(maps[k]['startedAtUs']) >= int(game['startedAtUs']) - 90*DAY_US
                              and matches(policy, builds[k], current, proofs, cutoff))
            result = coverage([maps[k] for k in selected], game)
            result['covered'] = result['covered'] and valid_profiles[mid]
            outcomes[policy] = result
        rows[mid] = dict(build=current, profileVerified=valid_profiles[mid], policies=outcomes)
    whole = {p:all(r['policies'][p]['covered'] for r in rows.values()) for p in POLICIES}
    return dict(mapIds=ids, cutoffAtUs=str(cutoff), unavailableHistory=dict(counts),
                timelyWithBuild=len(ready), maps=rows, whole=whole,
                dependencies={p:dependencies(rows,maps,p) for p in POLICIES if whole[p]})


def totals(series):
    result = {}
    for policy in POLICIES:
        ids = sorted(s for s,r in series.items() if r['whole'][policy])
        result[policy] = dict(individualMaps=sum(m['policies'][policy]['covered'] for r in series.values()
                                                for m in r['maps'].values()),
                              wholeMaps=sum(len(series[s]['mapIds']) for s in ids), seriesIds=ids)
    return result


def select_pool(sources, calendar, groups, splits, known, local):
    """Check all memberships before inspecting picks, including siblings outside the archive."""
    raw, meta, h2 = (index(source) for source in (sources['history']['maps'], sources['meta'], sources['h2']['rows']))
    leagues, games = calendar
    members = defaultdict(set)
    for m in raw.values():
        members[m['seriesId']].add(m['matchId'])
    for mid, g in games.items():
        members[g['series']].add(mid)
    held = {s for s,ids in members.items() if s and memberships(splits,s,ids)}
    require({s for s,v in groups.items() if v['status']=='previous_study'} == held & groups.keys(),
            'Recheck held TI series')
    todo = {s:r for s,r in groups.items() if r['status'] not in ('previous_study','already_calibrated')}
    require(len(todo) == 26 and {s for s,r in groups.items() if r['status']=='already_calibrated'} == {'1130710'},
            'Different remaining TI scope')
    targets = {k for r in todo.values() for k in r['mapIds']}
    first, last = (f(int(r['cutoffAtUs']) for r in todo.values()) for f in (min,max))
    for sid, row in todo.items():
        ids = row['mapIds']
        require(sid not in held and row['bestOf'] == 3 and set(ids) == members[sid]
                and row['cutoffAtUs'] == raw[ids[0]]['startedAtUs']
                and all(games[k]['league'] == LEAGUE and games[k]['valveMaps'] == ids
                        and h2[k]['nominalWindow'] == 'calibration' and h2[k]['seriesKey'] == series_key(sid)
                        and h2[k]['baselineEligible'] is True and h2[k]['pairedEligible'] is True
                        and micros(h2[k]['startedAt']) == int(raw[k]['startedAtUs']) for k in ids),
                'Unexpected target order, baseline or membership')
    map_keys, series_keys = set(known['mapIds']), set(known['openDotaSeriesIds'])
    pool, earlier = {}, set()
    for mid,m in raw.items():
        sid = m['seriesId']
        if not sid or sid == '0' or sid == prior.ewc.ASSIGNED or sid in held or m['isPro'] is not True:
            continue
        if mid not in targets and not (first - 90*DAY_US <= int(m['startedAtUs']) < int(m['completedAtUs']) < last):
            continue
        g = games.get(mid)
        require(g and g['series'] == meta[mid]['sourceSeriesId'] == sid
                and g['league'] == local[meta[mid]['leagueId']] and str(g['mode']) == meta[mid]['gameMode']
                and str(g['lobby']) == meta[mid]['lobbyType'], 'Unverified archive game')
        if g['mode'] != 2 or g['lobby'] != 1:
            continue
        require(mid in map_keys and sid in series_keys, 'Unregistered map or series')
        evidence.check_packet_map(mid, m, evidence.confirmed_game(mid,leagues,games), history=True)
        is_history = int(m['completedAtUs']) < last
        if is_history:
            earlier.add(mid)
        pool[mid] = prior.projection(m, g['league'], history=is_history)
        check_draft(pool[mid], mid)
    require(len(targets) == 67 and targets <= pool.keys(), 'Missing TI drafts')
    return todo, targets, pool, earlier


def verify_ti(pool, targets, builds, clocks, latest, sources, provider):
    """Read original replay headers for all known targets and raw clocks of usable TI history."""
    timed = {k for k,c in clocks.items() if pool[k]['leagueId'] == LEAGUE and k in builds
             and c.get('fetchedAt') and processed_before(c, latest)}
    require(timed == CLOCK_DIRS.keys(), 'Review TI processing set')
    ids = timed | (targets & builds.keys())
    raw = index(sources['history']['maps'])
    headers = replay_checks(ids,VPS,Path('.tools/h3-ti-calibration-headers'),raw,provider)
    require(all(headers[k]['serverBuild'] == builds[k] for k in ids), 'TI replay build differs')
    pins = read_pinned(*prior.audit.tier.MANIFEST)['receipts']
    checks = {}
    for mid, folder in CLOCK_DIRS.items():
        name = f's3-04-h3-ti-{folder}.json'
        receipt = read_pinned(prior.EVIDENCE/name, pins[name])
        pin = receipt['historicalClocks'][mid]['receiptSha256']
        record = read_pinned(Path(f'.tools/h3-ti-{folder}/stratz-{mid}.json'), pin)
        observed = clock_row(raw[mid], record, True, league=int(LEAGUE), version=189)
        require(all(clocks[mid][k] == v for k,v in observed.items()), 'Changed clock or draft')
        checks[mid] = dict(seriesId=pool[mid]['seriesId'], build=builds[mid],
                           receiptSha256=pin, headerSha256=headers[mid]['headerSha256'], **observed)
    return checks, {k:headers[k]['headerSha256'] for k in sorted(ids & targets)}


def verify_profiles(sources, targets, maps, builds, profiles):
    refs = [(micros(r['commit']['committer']['date']), r['sha']) for r in sources['refs']]
    valid = {}
    for mid in targets:
        row = maps[mid]
        sides = [[p['heroId'] for p in row['players'] if (p['slot'] >= 128) == dire] for dire in (False,True)]
        revision = next(key for at,key in refs if at < int(row['startedAtUs']))
        valid[mid] = (mid in builds and profile_values(profiles, builds[mid], sides,
                                                     sources['cat-'+revision]) is not None)
    return valid


def build(provider=Path('../dotaanalitic/.tools'), *, offline=True):
    frozen = prior.report('ti-1130710-history', prior.REPORT_SHA)
    parent = prior.audit.prior.effective_calibration()
    ti = prior.report('ti-clock-screen', prior.ti.REPORT_SHA)
    sources = load_sources()
    require(frozen['inputs']['sourcePins'] == digest(PINS.read_bytes())
            and frozen['verifiedCommon'] == parent['verifiedCommon']
            and not sources['h2']['independentTest'] and not sources['h2']['syntheticOnly'],
            'Historical inputs or scope changed')
    guard = read_pinned(prior.audit.WORK/'guard.json',prior.audit.GUARD)
    local = {r['leagueId']:r['providerLeagueId'] for r in read_pinned(*prior.EVENTS)['events']}
    cutoffs = [int(g['cutoffAtUs']) for g in ti['series'].values()
               if g['status'] not in ('previous_study','already_calibrated')]
    start, stop = min(cutoffs) - 90*DAY_US, max(cutoffs)
    meta = index(sources['meta'])
    leagues = {local[meta[m['matchId']]['leagueId']] for m in sources['history']['maps']
               if start <= int(m['startedAtUs']) and int(m['completedAtUs']) < stop}
    splits = protected_splits(provider,sources,leagues | {LEAGUE})
    groups, targets, pool, earlier = select_pool(sources, evidence.source_calendar(), ti['series'],
                                                splits, guard['inventory'], local)
    builds, clocks = prior.metadata(pool,ti)
    latest = max(int(r['cutoffAtUs']) for r in groups.values())
    checked, headers = verify_ti(pool,targets,builds,clocks,latest,sources,provider)
    cache = Collection(WORK,offline=offline)
    clients, profiles, changes = client_inventory(cache,sources)
    flags = verify_profiles(sources,targets,pool,builds,profiles)
    # A different hero digest rules out every relaxed policy before a complete index is needed.
    external = read_pinned(prior.audit.tier.CACHE/'h3-pc2-ewc-build-sensitivity-r1.json',PC2)['profileEvidence']
    contributors = {k for k in earlier if k in builds and k in clocks and clocks[k].get('fetchedAt')
                    and processed_before(clocks[k],latest)}
    foreign = {k for k in contributors if pool[k]['leagueId'] != LEAGUE}
    foreign_builds = {builds[k] for k in foreign}
    require(all(pool[k]['leagueId'] == prior.ewc.LEAGUE for k in foreign)
            and all(external[b]['heroResourceSha256'] not in {p['hero'] for p in clients.values()}
                    for b in foreign_builds), 'New compatible external source, verify full client files')
    series = {s:assess(s, row['mapIds'],pool,builds,clocks,clients,flags) for s,row in groups.items()}
    return dict(format='h3-ti-build-sensitivity-v1',scope='archived_draft_coverage_only',
                inputs=dict(historyReview=prior.REPORT_SHA, ti=prior.ti.REPORT_SHA,
                            ewc=prior.ewc.REPORT_SHA, ewcResources=PC2, priorInputs=frozen['inputs'],
                            clientArchives=ARCHIVES), clients=clients, comparisons=changes,
                targetMaps=len(targets), wholeSeries=len(groups), targetReplayHeaders=headers,
                targetsWithProfile=sum(flags.values()), historyMaps=len(earlier),
                historyByLeague=dict(Counter(pool[k]['leagueId'] for k in earlier)),
                externalTimelyWithBuild=len(foreign),
                externalHeroHashes={b:external[b]['heroResourceSha256'] for b in sorted(foreign_builds)},
                knownTimelyTi=checked, policies=totals(series), series=series,
                verifiedCommon=parent['verifiedCommon'],remainingMaps=frozen['remainingMaps'],
                strictSeparationOnly=frozen['strictSeparationOnly'], calibrationMapsAdded=0,
                targetOutcomesIncluded=False, scoringPerformed=False, trainingPerformed=False,
                independentEvaluation=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--collect-resources', action='store_true',
                        help='Allow only missing pinned TI client files to be downloaded from GitHub')
    args = parser.parse_args()
    if args.collect_resources:
        WORK.mkdir(parents=True, exist_ok=True)
        with locked(WORK):
            result = build(offline=False)
    else:
        result = build()
    require(fingerprint(result) == REPORT_SHA, 'Changed TI comparison')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(policies=result['policies'], sha256=REPORT_SHA)))
