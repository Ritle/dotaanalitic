"""Audit alternatives for TI 1130710 without using V1 test series or obtaining outcomes."""
import argparse
from collections import Counter, defaultdict
from itertools import combinations
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from build_h3_development_tables import DAY_US, EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
import h3_calibration_sources as evidence
from review_h3_1win_calibration import memberships, protected_splits
import review_h3_1win_clock_screen as win
import review_h3_calibration_provenance as audit
import review_h3_calendar_coverage as calendar
import review_h3_ewc_clock_screen as ewc
from review_h3_ewc_clocks import coverage, processed_before
from review_h3_joint_calendar import EVENTS
from review_h3_late_pilot_builds import read_pinned
import review_h3_ti_1130710 as target
import review_h3_ti_clock_screen as ti
import review_h3_ti_cross_6902_6903 as cross

SECOND = 10**6
PILOT = '89d9ccd7fce36159dc010cc907763968431813332f6584088a57b85a86015e51'
EPL = 'ef646b2f0ac80dd68f9a362147b102944b79ccff3be9dfeae86f3add3a5bd3c2'
REPORT_SHA = '8f0dd999767318cc2795c6374430f238288a542f9a41f050e41a11da09b21969'


def report(name, sha):
    return read_pinned(EVIDENCE / ('s3-04-h3-' + name + '.json'), sha)


def screen_ids(archive, groups, splits, known, cutoff):
    """Prune entire held series by metadata only, before reading any drafts."""
    map_ids, series_ids = set(known['mapIds']), set(known['openDotaSeriesIds'])
    counts, ids = Counter(), []
    for mid, row in archive.items():
        sid = row['seriesId']
        if not (cutoff - 90 * DAY_US <= int(row['startedAtUs']) < int(row['completedAtUs']) < cutoff):
            continue
        counts['inWindow'] += 1
        if not sid or sid == '0' or row['isPro'] is not True:
            counts['unbound'] += 1
        elif sid == target.SERIES or sid == ewc.ASSIGNED:
            counts['ownOrPeerSeries'] += 1
        elif memberships(splits, sid, groups[sid]):
            counts['protected'] += 1
        else:
            require(mid in map_ids and sid in series_ids, 'Review unregistered history before opening drafts')
            ids.append(mid)
    return sorted(ids), counts


def disposition(row, build, clock, start, cutoff):
    if build and build != target.BUILD:
        return 'otherBuild'
    if clock:
        times = [clock.get(key) for key in ('parsedDateTime','statsDateTime')]
        require(all(v is None or (type(v) is int and int(row['completedAtUs']) <= v * SECOND)
                    for v in times), 'Invalid processing time')
        if any(v is not None and v * SECOND >= cutoff for v in times):
            return 'late'
        if build == target.BUILD and clock.get('fetchedAt') and all(v is not None for v in times):
            require(processed_before(clock, cutoff)
                    and max(times) * SECOND <= micros(clock['fetchedAt']), 'Invalid receipt time')
            return 'confirmed'
    # A client commit is a search hint, never a replay header or proof of incompatibility.
    return 'missingInWindow' if int(row['startedAtUs']) >= start * SECOND else 'missingEarlier'


def assess(targets, pool, builds, clocks, start):
    """Test the union of all eligible sources, an upper bound on any replacement subset."""
    require(len(targets) == 2 and len({m['matchId'] for m in targets}) == 2
            and targets[0]['seriesId'] == targets[1]['seriesId']
            and int(targets[0]['completedAtUs']) < int(targets[1]['startedAtUs']), 'Incomplete target pair')
    cutoff = int(targets[0]['startedAtUs'])
    classified = {}
    for mid, row in sorted(pool.items()):
        win.check_draft(row, mid)
        require(row['seriesId'] != targets[0]['seriesId'] and int(row['completedAtUs']) < cutoff
                and int(row['startedAtUs']) >= cutoff - 90 * DAY_US, 'Ineligible earlier map')
        classified[mid] = disposition(row, builds.get(mid), clocks.get(mid), start, cutoff)
    results = {}
    for m in targets:
        win.check_draft(m, m['matchId'])
        pairs = {k:ti.pair_coverage([v], m) for k,v in pool.items()
                 if int(v['startedAtUs']) >= int(m['startedAtUs']) - 90 * DAY_US}
        measured = coverage([pool[k] for k in sorted(pairs) if classified[k] == 'confirmed'], m)
        cells = {}
        for tag in ti.SIDES:
            ids = sorted(k for k in pairs if pairs[k][tag])
            cells[tag] = {state:[k for k in ids if classified[k] == state]
                          for state in ('confirmed','late','missingInWindow','missingEarlier')}
            cells[tag]['otherBuildCount'] = sum(classified[k] == 'otherBuild' for k in ids)
            require(bool(cells[tag]['confirmed']) == bool(measured['pairs'][tag]), 'Pair support mismatch')
        results[m['matchId']] = dict(pairs=cells, heroesWithKills=measured['heroesWithKills'],
                                     covered=measured['covered'])
    return dict(targets=results, wholeSeriesCovered=all(row['covered'] for row in results.values()),
                mapsByStatus=dict(Counter(classified.values())),
                confirmedIds=[k for k,v in classified.items() if v == 'confirmed'])


def metadata(pool, archive):
    builds, clocks = {}, {}
    ewc_report = report('ewc-clock-screen', ewc.REPORT_SHA)
    win_report = report('1win-clock-screen', win.REPORT_SHA)
    pilot = report('1win-essence-ii', PILOT)['replayPilot']['headers']
    epl = report('epl-1157594-replay-review', EPL)['replayProofs']

    def add(mid, build):
        if mid in pool:
            require(builds.setdefault(mid, build) == build, 'Different server builds')

    for data in (archive, ewc_report, win_report):
        for mid, build in data.get('verifiedBuilds', {}).items():
            add(mid, build)
        for mid, clock in data['processing'].items():
            if mid in pool:
                row = pool[mid]
                require(all(clock[k] == row[k] for k in ('seriesId','leagueId','completedAtUs'))
                        and clocks.setdefault(mid, clock) == clock, 'Different clock or source map')
    for mid, row in win_report['buildOnly'].items():
        add(mid, row['build'])
    for headers in (pilot, epl):
        for mid, header in headers.items():
            add(mid, header['serverBuild'])
    return builds, clocks


def projection(row, league, *, history):
    # No winner, account, score or actual kill total is used, only historical field availability.
    players = [dict(slot=p['slot'], heroId=p['heroId'],
                    kills=p['kills'] if history else None) for p in row['players']]
    return dict(matchId=row['matchId'], seriesId=row['seriesId'], leagueId=league, isPro=row['isPro'],
                startedAtUs=row['startedAtUs'], completedAtUs=row['completedAtUs'], players=players)


def dire_pairs(target_map, prior_map):
    """Either historical side can supply an unordered ally pair for current Dire."""
    dire = {p['heroId'] for p in target_map['players'] if p['slot'] >= 128}
    pairs = []
    for side in (False, True):
        allies = {p['heroId'] for p in prior_map['players'] if (p['slot'] >= 128) == side}
        pairs.extend(combinations(sorted(dire & allies), 2))
    return sorted(pairs)


def receipt_checks(provider, archive, sources, parent, builds, clocks, cell):
    """Recheck both target headers and every timed candidate on the same build."""
    pins = read_pinned(*audit.tier.MANIFEST)['receipts']
    names = {mid:'1130710' for mid in target.TARGETS}
    receipts = {'8946228708':'1130625', '8946285985':'1130669', '8946337070':'1130625',
                '8946161660':'1130665', '8946260898':'1130641', '8946428867':'1130625'}
    require({k for k in clocks if builds.get(k) == target.BUILD} == receipts.keys(),
            'Review changed processing coverage on target build')
    names.update(receipts)
    headers = target.replay_checks(list(names), Path('.tools/h3-ti-calibration-vps'),
                                   Path('.tools/h3-ti-calibration-headers'), archive, provider)
    m2 = target.TARGETS[1]
    row, = [r for r in parent['rows'] if r['matchId'] == m2]
    heroes = sources['cat-' + row['catalogueRevision']]
    late = {}
    for mid, source in names.items():
        name = f's3-04-h3-ti-{source}.json'
        receipt = read_pinned(EVIDENCE/name, pins[name])
        h = headers[mid]
        require(h == receipt['headers'][mid] and h['serverBuild'] == target.BUILD, 'Different replay header')
        if mid in target.TARGETS:
            continue
        pin = receipt['historicalClocks'][mid]['receiptSha256']
        raw = read_pinned(Path(f'.tools/h3-ti-{source}/stratz-{mid}.json'), pin)
        observed = target.clock_row(archive[mid], raw, True, league=int(ti.LEAGUE), version=target.VERSION)
        require(builds[mid] == target.BUILD and all(clocks[mid][k] == v for k,v in observed.items()),
                'Different STRATZ processing evidence')
        if mid not in cell['late']:
            continue
        pairs = dire_pairs(archive[m2], archive[mid])
        require(pairs, 'No Dire substitute on historical side')
        late[mid] = dict(seriesId=archive[mid]['seriesId'], build=h['serverBuild'],
                         headerSha256=h['headerSha256'], clockReceiptSha256=pin,
                         parsedAtUnix=observed['parsedDateTime'], statsAtUnix=observed['statsDateTime'],
                         fetchedAt=observed['fetchedAt'],
                         pairs=[[dict(heroId=k, name=heroes[str(k)]['localized_name']) for k in pair]
                                for pair in pairs])
    require(sorted(late) == cell['late'], 'Review additional late pairs')
    return late


def patch_control(provider, archive, builds, cell):
    """A provider patch and parser version cannot stand in for replay header evidence."""
    ids = cell['missingEarlier'] + cell['late'] + ['8912622476','8921343589']
    controls = defaultdict(set)
    for mid in ids:
        path = provider/'v1-retest-collection-20261106'/'cache'/f'map-{mid}.json'
        record = json.loads(path.read_bytes())
        require(digest(record['rawBody'].encode()) == record['source']['payloadSha256']
                == archive[mid]['receiptSha256'], 'Different OpenDota body')
        game = json.loads(record['rawBody'])
        require(str(game['match_id']) == mid and str(game['series_id']) == archive[mid]['seriesId']
                and game['start_time'] * SECOND == int(archive[mid]['startedAtUs']), 'Different OpenDota map')
        controls[game['patch'],game['version']].add(builds.get(mid))
    require(len(controls) == 1, 'Revisit provider patch metadata')
    ((patch, version), versions), = controls.items()
    require(None in versions and target.BUILD in versions and len(versions) >= 3, 'Missing cross-build control')
    return dict(maps=len(ids), openDotaPatch=patch, openDotaVersion=version,
                verifiedDistinctBuilds=sorted(versions - {None}), inferredBuilds=0)


def build(provider=Path('../dotaanalitic/.tools')):
    provenance = report('calibration-provenance', audit.REPORT_SHA)
    parent = audit.prior.effective_calibration()
    prior = provenance['series'][target.SERIES]
    scope = report('ti-cross-6902-6903', cross.REPORT_SHA)
    clock = report('ti-clock-screen', ti.REPORT_SHA)
    sid, targets = target.SERIES, target.TARGETS
    cutoff = int(prior['cutoffAtUs'])
    original = clock['series'][sid]
    require(original['mapIds'] == prior['mapIds'] == targets and original['status'] == 'already_calibrated'
            and all(clock['verifiedBuilds'][k] == target.BUILD for k in targets)
            and original['cutoffAtUs'] == prior['cutoffAtUs'] and parent['verifiedCommon'] == provenance['verifiedCommon']
            and [r['matchId'] for r in parent['rows'] if r['seriesKey'] == target.KEY] == targets,
            'Different series, calibration or server build')
    src = load_sources()
    archive, meta = index(src['history']['maps']), index(src['meta'])
    guard = read_pinned(audit.WORK/'guard.json', audit.GUARD)
    local = {r['leagueId']:r['providerLeagueId'] for r in read_pinned(*EVENTS)['events']}
    leagues, games = evidence.source_calendar()
    members = defaultdict(set)
    for source, field in ((archive,'seriesId'), (games,'series')):
        for mid, row in source.items():
            if row[field]:
                members[row[field]].add(mid)
    event_ids = {local[meta[k]['leagueId']] for k,v in archive.items()
                 if cutoff - 90 * DAY_US <= int(v['startedAtUs']) and int(v['completedAtUs']) < cutoff}
    splits = protected_splits(provider, src, event_ids)
    held = {k:memberships(splits, archive[k]['seriesId'], members[archive[k]['seriesId']])
            for k in prior['historyIds']}
    require({k:v for k,v in held.items() if v} == provenance['earlierStudyOverlap']
            and members[sid] == set(targets) and not memberships(splits, sid, targets)
            and games[targets[0]]['start'] * SECOND == cutoff, 'Revisit historical overlap or target scope')
    ids, counts = screen_ids(archive, members, splits, guard['inventory'], cutoff)
    pool = {}
    for mid in ids:
        game = games.get(mid)
        require(game and game['league'] == local[meta[mid]['leagueId']]
                and str(game['mode']) == meta[mid]['gameMode'] and str(game['lobby']) == meta[mid]['lobbyType']
                and game['series'] == meta[mid]['sourceSeriesId'], 'Inconsistent calendar binding')
        if game['mode'] != 2 or game['lobby'] != 1:
            counts['wrongModeOrLobby'] += 1
            continue
        evidence.check_packet_map(mid, archive[mid], evidence.check_history(mid, sid, cutoff, leagues, games),
                                  history=True)
        pool[mid] = projection(archive[mid], game['league'], history=True)
    require(set(prior['historyIds']) & pool.keys() == {k for k,v in held.items() if not v},
            'Disputed history reused or clean donor dropped')
    frozen = []
    for mid in targets:
        game = evidence.confirmed_game(mid, leagues, games)
        require(game['valveMaps'] == targets and game['league'] == ti.LEAGUE, 'Target not in TI bracket')
        evidence.check_packet_map(mid, archive[mid], game, history=False)
        frozen.append(projection(archive[mid], game['league'], history=False))
    start = scope['window']['startInclusive']
    window = {k for k,g in games.items() if start <= g['start'] < cutoff // SECOND}
    require(scope['window']['marginHours'] == 8 and scope['window']['endExclusive'] * SECOND >= cutoff
            and window == {k for k in scope['openDota']['controlMapIds'] if games[k]['start'] * SECOND < cutoff}
            and all(games[k]['league'] == ti.LEAGUE for k in window)
            and scope['openDota']['externalDrafts'] == 0, 'Revisit external calendar')
    builds, clocks = metadata(pool, clock)
    result = assess(frozen, pool, builds, clocks, start)
    key = result['targets'][targets[1]]['pairs']['direAlly']
    require(not result['wholeSeriesCovered'] and not key['confirmed'] and not key['missingInWindow']
            and key['late'] == ['8946260898','8946428867'], 'Revisit whole-series replacement options')
    late = receipt_checks(provider, archive, src, parent, builds, clocks, key)
    control = patch_control(provider, archive, builds, key)
    return dict(format='h3-ti-1130710-history-v1', scope='retrospective_replacement_screen_only',
                inputs=dict(calibration=audit.prior.win.PARENT[1], provenance=audit.REPORT_SHA,
                            sourcePins=digest(PINS.read_bytes()), leagueIndex=EVENTS[1], exposure=audit.GUARD,
                            splits=audit.prior.win.PROTECTION, openDotaCalendar=calendar.PAGE_SHA,
                            valveInventory=calendar.INVENTORY, receiptManifest=audit.tier.MANIFEST[1],
                            crossEvent=cross.REPORT_SHA, ti=ti.REPORT_SHA,
                            ewc=ewc.REPORT_SHA, essence=win.REPORT_SHA, pilot=PILOT, epl=EPL),
                seriesId=sid, targetMapIds=targets, build=target.BUILD, cutoffAtUs=str(cutoff),
                priorMemberships=held, archiveCounts=dict(**counts, reviewed=len(pool)),
                reviewedByLeague=dict(Counter(v['leagueId'] for v in pool.values())),
                planningWindow=dict(startInclusive=start, endExclusive=cutoff//SECOND, marginHours=8,
                                    started=len(window), reviewed=len(window & pool.keys()),
                                    stillPlaying=sorted(k for k in window if games[k]['end'] * SECOND >= cutoff),
                                    otherLeaguesInCalendar=0, clientDateIsBuildProof=False),
                secondMapDireLate=late, patchControl=control,
                lastUnknownDireStart=max((games[k]['start'] for k in key['missingEarlier']), default=None),
                **result, verifiedCommon=parent['verifiedCommon'], remainingMaps=provenance['remainingMaps'],
                strictSeparationOnly=provenance['sensitivityOnly'], calibrationChanged=False,
                targetOutcomesIncluded=False, scoringPerformed=False, trainingPerformed=False,
                independentEvaluation=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Changed replacement audit')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(**result['archiveCounts'], covered=result['wholeSeriesCovered'], sha256=REPORT_SHA)))
