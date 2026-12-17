"""Reconcile EWC whole series and screen archived H3 hero pairs without network or scoring."""
import argparse
from collections import Counter
import json
from pathlib import Path
import re

from audit_h3_expansion import PINS, digest, index, load_sources
from build_h3_development_tables import EVIDENCE, SLOTS, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
from plan_h3_calibration_recovery import BRACKETS, inventory
from review_h3_1win_calibration import REPORT_SHA as PARENT, memberships, protected_splits
from review_h3_1win_clock_screen import add_clock, check_draft, screen
from review_h3_ewc_1118590 import REPORT_SHA as EARLY
from review_h3_ewc_1119295 import REPORT_SHA as JULY11
from review_h3_ewc_1121211 import GUARD, PLAN, REPORT_SHA as JULY17
from review_h3_ewc_clocks import body
from review_h3_ewc_openers import REPORT_SHA as OPENERS, SOURCES, WORK as FIRST
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import read_pinned
from review_h3_ti_clock_screen import PEER, build_options, possible_pairs
from review_h3_tier1_calibration import CACHE, LIMIT, MANIFEST, PC2, START, observe, series_key
from run_h3_discovery import candidates

WORK = Path('.tools/h3-ewc-clock-screen')
LEAGUE = '19785'
ASSIGNED = '1120991'
GUARD_SHA = '55c3783bd03280a4328a5c5400bb894541c65af3aff39f9450764e772aca50f7'
REPORT_SHA = 'e2cb9bcb4aecfb8240fcaa5640203b38cf46b20b7415017b5432664ad5448d60'
PEER_PINS = {
    'build-sensitivity': '7e17e2df06a7ccc6bde0b7ceb2df75ab511adbf9205cd54c4c0070116e2986ce',
    '12-series-exposure': 'a57bcbc8be08ef1c59cfbe51ff459ad63de5fd5d50ebacd7fbb1ceb7d7781902',
    '1119240-readiness': '457633a0508d4e2fb1ca1f336c0406da61b6e9e7f9b2a9616292b768d9321c6c',
    '1119241-readiness': 'b20d528a8a25cc36c577e308b675afad71a8fd01639aeb5f619bafa470faac5e',
    '1119035-readiness': '88805a8f9236eeb10f5db7a16bd8a745995600d58be075c77e749248af2fb5cd',
    '1119737-readiness': 'a5fd28ceea139eb34d7d99f31be24f1ced1c7aab31a09dc47b54719414b41789',
    '1119761-readiness': 'c5d4b8c0b33a6ab2bc78201fb5ad842f7503457b23bdc2b9ed2a57a697e30460',
    '1118710-readiness': '2529be84da001bb7e26973603a3b6934bcb9bc198e3a176f21fe13485d65e82e',
    '1118970-readiness': '4cc44ff24602130b8e6964526e6b6e9537388585e754fef283f621cba1971b69',
    'early-reserve-readiness': '5999a06c3b52db343b6f168a33f217ad32086cdb402b172b8909d7a80496b992',
    '1118447-history-recovery': 'ea1aee3db7d3e4defc70343bbcc50d9fc86cbb40e2b03f25c0ef9eec69956e06',
    '1119733-pilot': '59dc4959f9bd8092ccda5b0ccdee4f295e8c64dff048f6330161f0e9d1395234',
    '1119315-pilot': '6da731ea78ac529d2ee4b73e75d7cf683b308996c9dcc8b4dae0efc303371130',
    '1119680-pilot': '24d0f50c375e655ca491e6a6a959a695a4c74ea8a8bcc0ca62a8d97dde0715a3',
    '1118895-pilot': 'eb19c46a24a8fad816a403cd0506aa842f2774d0bb7984886e43d8fe9df46ed9',
    'later-client-windows': 'fc4ff2f761ae4835764923161b2149151235d43d61015d08fe80c4ecbd719fe9',
    '6857-replan': '6172ba6a48bb38c556e5f7f9e7a2c764c246116305e80753a65b002a8f7d4424',
    '1119248-mode-audit': 'fcb4ce1622c5b77843fdcd5d7272e03bf5ab20da08a35321f57a275fe7f30295',
    '1118190-early-clock': '63c4144131e9e912ea1c43475ea68deb0f5fda8e4da6f873237f7c9a08e0b08f',
    '1118397-dire-history': 'b5d6320a5c0ca39757c81346015c705665a4e1ea4d69553800afae8db702aa5e',
    '6856-replan': '67b87af89174b2173966f28833daf726b6d2a280e8b70422b498fcf5fa048518',
    'additional': '1e2b364c35a12aeb19cd7e3ffd229a4338f4fb6e277c77f9222e059b7a1e5cd1'
}


def peer_reports():
    result = {}
    for key, sha in PEER_PINS.items():
        name = f'h3-pc2-ewc-{key}-r1.json'
        paths = (WORK / (sha + '.json'), WORK / name, PEER / (sha + '.json'), CACHE / name,
                 PC2 / 'ewc/h3-pc2-tier1-ewc-additional-r1.json' if key == 'additional'
                 else PLAN[0].parent / ('pc2-' + key.split('-')[0] + '.json'))
        path = next((p for p in paths if p.is_file()), None)
        require(path is not None, f'Missing peer evidence {key}: {sha}')
        result[key] = read_pinned(path, sha)
    return result


def reconcile(bracket, primary, peer, expected_count):
    """Match complete ordered series to the three non-overlapping PC2 lists."""
    rows = candidates(bracket, LEAGUE, dict(start=START, end=LIMIT), LIMIT)
    require(str(bracket['info']['league_id']) == LEAGUE and len(rows) == len(bracket['series_infos']),
            'Ambiguous EWC series or map')
    complete, incomplete = {}, {}
    for sid, row in rows.items():
        proof = source_membership(bracket, row['maps'], sid, check_score=True)
        if proof['status'] != 'complete_map_list':
            incomplete[sid] = proof['status']
            continue
        require(proof['sourceMapIds'] == row['maps'], 'Different map order in Valve node')
        complete[sid] = dict(row, bestOf=proof['bestOf'])

    extra = peer['additional']
    lists = dict(frozen=peer['build-sensitivity']['series'],
                 additional=[*extra['withoutVerifiedFullSeries'], *extra['featureReadyCandidates'],
                             extra['otherBuildDeferred']],
                 separate=peer['12-series-exposure']['series'])
    selected = {}
    for source, records in lists.items():
        for item in records:
            sid = item['seriesId']
            ids = item.get('targetMapIds') or item.get('mapIds') or [
                t['mapId'] for t in item.get('targets', item.get('targetMaps', []))]
            require(sid in complete and sid not in selected and ids == complete[sid]['maps'],
                    'Missing, repeated or changed peer series')
            selected[sid] = dict(complete[sid], origin=source)
    require(len(selected) == expected_count and set(primary) == {
        sid for sid, row in selected.items() if row['origin'] == 'frozen'
    } and all(selected[s]['maps'] == g['maps'] for s, g in primary.items()), 'H2 or PC2 inventory changed')
    return selected, {sid: complete[sid]['maps'] for sid in sorted(complete.keys() - selected.keys())}, incomplete


def exposed(known, sid, ids):
    return sid in known['openDotaSeriesIds'] and set(ids) <= set(known['mapIds'])


def partition(groups, known, splits, parent, outside_mode):
    accepted = {s: {r['matchId'] for r in parent['rows'] if r['seriesKey'] == series_key(s)} for s in groups}
    held = {}
    for sid, row in groups.items():
        ids = row['maps']
        conflicts = memberships(splits, sid, ids)
        registered = exposed(known, sid, ids)
        if accepted[sid]:
            require(accepted[sid] == set(ids) and registered and not conflicts and sid != ASSIGNED
                    and sid not in outside_mode, 'Invalid prior calibration membership')
            held[sid] = 'already_calibrated'
        elif sid == ASSIGNED:
            held[sid] = 'peer_owned'
        elif conflicts:
            held[sid] = 'previous_study'
        elif not registered:
            held[sid] = 'unconfirmed_exposure'
        elif sid in outside_mode:
            held[sid] = 'outside_mode'
    return held


def drafts(groups, held, history, week, opener):
    """Reconstruct only pro draft projections. Never pull results into the screen."""
    require(digest(week['body'].encode()) == week['sha256'], 'Different weekly index')
    page = json.loads(week['body'])
    rows = {r['match_id']: r for r in page['rows']}
    require(len(rows) == page['rowCount'] == len(page['rows']) and
            all(r['total'] == len(rows) for r in rows.values()), 'Invalid weekly page')
    pool, origins = {}, Counter()
    for sid, group in groups.items():
        if held.get(sid) not in (None, 'already_calibrated'):
            continue
        for mid in group['maps']:
            def record(start, end, players):
                m = dict(matchId=mid, seriesId=sid, leagueId=LEAGUE, isPro=True,
                         startedAtUs=str(start), completedAtUs=str(end),
                         players=sorted(players, key=lambda x: x['slot']))
                check_draft(m, mid)
                require(pool.setdefault(mid, m) == m, 'Different historical draft or timestamps')

            if mid in history:
                m = history[mid]
                require(m['matchId'] == mid and m['isPro'] is True and m['seriesId'] == sid,
                        'Unexpected frozen draft')
                record(m['startedAtUs'], m['completedAtUs'],
                       [dict(slot=p['slot'], heroId=p['heroId']) for p in m['players']])
                origins['frozen'] += 1
            if mid in rows:
                r = rows[mid]
                require(r['series_id'] == sid and r['leagueid'] == LEAGUE and r['lobby_type'] == 1
                        and r['tier'] in ('professional', 'premium') and r['slots'] == SLOTS,
                        'Invalid Explorer source')
                record(r['start_time'] * 10**6, (r['start_time'] + r['duration']) * 10**6,
                       [dict(slot=s, heroId=h) for s, h in zip(r['slots'], r['heroes'], strict=True)])
                origins['overlap' if mid in history else 'weeklyOnly'] += 1
            if mid == str(opener['match_id']):
                require(str(opener['series_id']) == sid and str(opener['leagueid']) == LEAGUE
                        and opener['league']['tier'] in ('premium', 'professional')
                        and opener['lobby_type'] == 1 and opener['game_mode'] == 2, 'Invalid opener')
                record(opener['start_time'] * 10**6, (opener['start_time'] + opener['duration']) * 10**6,
                       [dict(slot=p['player_slot'], heroId=p['hero_id']) for p in opener['players']])
                origins['opener'] += 1
            require(mid in pool, 'Missing EWC draft')
        ids = group['maps']
        require(int(pool[ids[0]]['startedAtUs']) == group['start'] * 10**6
                and all(int(pool[a]['completedAtUs']) < int(pool[b]['startedAtUs']) for a, b in zip(ids, ids[1:])),
                'Changed first cutoff or map order')
    return pool, origins


def observations(src, peer, pool, parent, observed_at):
    files = read_pinned(*MANIFEST)['receipts']
    proofs = {k: read_pinned(EVIDENCE / k, sha) for k, sha in files.items() if k.startswith('s3-04-h3-ewc-')}
    headers, times = observe(src, proofs)
    builds = {mid: b for mid, b in headers.items() if mid in pool}
    clocks = {}

    def add(mid, version):
        if mid in pool and version is not None:
            require(re.fullmatch(r'[0-9]+', version) and builds.setdefault(mid, version) == version,
                    'Conflicting EWC server builds')

    def clock(mid, row, origin):
        if mid not in pool:
            return
        pair = {k: row[k] for k in ('parsedDateTime', 'statsDateTime')}
        require(times.setdefault(mid, pair) == pair, 'Conflicting EWC processing clocks')
        entry = {}
        add_clock(entry, pool, mid, row, origin, observed_at)
        if mid not in clocks or (row.get('fetchedAt') and (not clocks[mid]['fetchedAt']
                                 or micros(row['fetchedAt']) < micros(clocks[mid]['fetchedAt']))):
            clocks[mid] = entry[mid]

    def receipt(mid, raw):
        if mid not in pool:
            return
        payload = body(raw)
        game, m = payload['data']['match'], pool[mid]
        require(not payload.get('errors') and str(game['id']) == mid and str(game['leagueId']) == LEAGUE
                and str(game['seriesId']) == m['seriesId'] and game['startDateTime'] * 10**6 == int(m['startedAtUs'])
                and (game['startDateTime'] + game['durationSeconds']) * 10**6 == int(m['completedAtUs'])
                and sorted((p['playerSlot'], p['heroId']) for p in game['players'])
                == [(p['slot'], p['heroId']) for p in m['players']], 'Different STRATZ draft')
        clock(mid, dict(game, fetchedAt=raw['fetchedAt']), 'stratz')

    for row in parent['rows']:
        add(row['matchId'], row['serverBuild'])
    for mid, row in src['ewc-provider-clocks']['clocks'].items():
        if mid in times:
            clock(mid, row, 'pc1')
    for report in proofs.values():
        for mid, row in report.get('historicalClocks', {}).items():
            clock(mid, row, 'pc1')
    for name, sha in files.items():
        if name.startswith('stratz-'):
            receipt(name[7:-5], read_pinned(CACHE / name, sha))
    early = read_pinned(EVIDENCE / 's3-04-h3-ewc-1118590-calibration.json', EARLY)
    for mid, row in early['earlyMaps']['history'].items():
        if mid in pool:
            require(row['seriesId'] == pool[mid]['seriesId'] and row['league'] == LEAGUE, 'Wrong earlier series')
            clock(mid, dict(row, completedAtUs=int(row['completedAtUs'])), 'pc1')
    openers = read_pinned(EVIDENCE / 's3-04-h3-ewc-openers-calibration.json', OPENERS)
    for entry in openers['recovered'].values():
        for mid in entry['targets']:
            add(mid, entry['build'])
    name = 'stratz-8889538949.json'
    receipt('8889538949', read_pinned(FIRST / name, read_pinned(*SOURCES)['receipts'][name]))
    for suffix, sha, field in [('1119295', JULY11, 'observedBuilds'), ('1121211', JULY17, 'headerBuilds')]:
        for mid, version in read_pinned(EVIDENCE / f's3-04-h3-ewc-{suffix}-readiness.json', sha)[field].items():
            add(mid, version)

    for entry in peer['build-sensitivity']['series']:
        for row in entry['targets']:
            add(row['mapId'], row['observedBuild'])
    for entry in peer['12-series-exposure']['series']:
        for row in entry['targets']:
            add(row['mapId'], row['verifiedBuild'])
    for entry in peer['additional']['featureReadyCandidates']:
        for row in entry['targetMaps']:
            require(pool[row['mapId']]['players'] == row['finalHeroesBySlot'], 'Different PC2 draft')
            add(row['mapId'], row['build'])
    for row in peer['1118710-readiness']['replayEvidence']['items']:
        add(row['matchId'], row['header']['directoryVersion'])
    for report in (peer['early-reserve-readiness']['series']['1118153'], peer['1118447-history-recovery'],
                   peer['1118970-readiness']):
        for mid, row in report['h3'].get('targetReplays', report['h3'].get('targets')).items():
            require(row['header']['directoryVersion'] == row['serverBuild'], 'Different peer build')
            add(mid, row['serverBuild'])
    donor = peer['1118190-early-clock']['mandatoryEwcSource']
    receipt(donor['matchId'], donor['clockReceipt'])
    add(donor['matchId'], donor['replayProof']['header']['directoryVersion'])
    for name in ('1119680-pilot', '1119733-pilot', '1118895-pilot', '1119315-pilot'):
        report = peer[name]
        for row in report.get('headers', []):
            add(row['mapId'], row['serverBuild'])
        for mid, row in report.get('historicalProcessing', report.get('historicalProcessingClocks', {})).items():
            clock(mid, row, 'pc2')
    for sid in ('1119035', '1119240', '1119241', '1119737', '1119761'):
        report = peer[sid + '-readiness']
        evidence = report.get('h3EventPoolScreen', report)
        for mid, row in evidence.get('replayHeaders', evidence.get('replayEvidence')).items():
            if row.get('source') == 'pinned_previous_valve_capture':
                name = 's3-04-h3-ewc-calibration-batch.json'
                require(files[name] == row['sourceDocumentSha256']
                        and proofs[name]['headers'][mid]['headerSha256'] == row['headerSha256'],
                        'Different reused header')
            else:
                require(row['gameMode'] == 2 and row['lobbyType'] == 1
                        and row['serverBuild'] == row['replayHeader']['directoryVersion'], 'Different peer header')
            add(mid, row['serverBuild'])
        for mid, row in evidence.get('clocks', evidence.get('originalDonorProcessingClocks', {})).items():
            clock(mid, row, 'pc2')
    require(pool.keys() & times.keys() == clocks.keys(), 'Missing EWC clock pair')
    return builds, clocks


def planning_windows(peer):
    # Dates narrow the search only. Never assign a build from these bounds.
    early = peer['6856-replan']['window']
    middle = peer['6857-replan']['clientSearchWindow']
    late = peer['later-client-windows']['windows']
    first, second = int(middle['firstArchiveAtUs']), int(middle['nextArchivedBuildAtUs'])
    windows = [dict(build='6856', startUs=int(early['donorArchiveHintAtUs']), endUs=first),
               dict(build='6857', startUs=first, endUs=second), *late]
    require(early['timestampsUsedForPlanningOnly'] and middle['archiveTimesUsedForPlanningOnly']
            and all(a['endUs'] == b['startUs'] > a['startUs'] for a, b in zip(windows, windows[1:]))
            and all(v['startUs'] == min(micros(v[k]['at']) for k in ('steamTracking', 'mirror')) for v in late),
            'Changed build hints')
    return windows


def assess(groups, held, pool, builds, clocks, windows, margins):
    decisions, ready, clock_only = {}, [], []
    leads = {str(h): [] for h in margins}
    for sid, row in sorted(groups.items()):
        ids = row['maps']
        item = dict(mapIds=ids, leagueId=LEAGUE, bestOf=row['bestOf'], cutoffAtUs=str(row['start'] * 10**6),
                    origin=row['origin'])
        decisions[sid] = item
        if sid in held:
            item['status'] = held[sid]
            continue
        review = screen(pool, sid, ids, clocks, builds, best_of=row['bestOf'], require_build=True,
                        include_gaps=True)
        require(review['cutoffAtUs'] == item['cutoffAtUs'], 'Wrong H3 cutoff')
        gaps = review.pop('gaps')
        item.update(review, missingTargetHeaders=[k for k in ids if k not in builds], missingConditions=len(gaps))
        if not gaps:
            ready.append(sid)
        elif item['status'] == 'needs_metadata':
            if not item['missingTargetHeaders'] and all(
                    any(mid in builds for mid in gap['unverified']) for gap in gaps):
                clock_only.append(sid)
            require(row['start'] * 10**6 >= windows[0]['startUs'] and
                    all(builds[k] in {v['build'] for v in windows} for k in ids if k in builds),
                    'Extend planning hints before interpreting this target')
            for margin in margins:
                if possible_pairs(pool, ids, builds, clocks, windows, margin):
                    leads[str(margin)].append(sid)
            # Locate the missing pair types even after allowing unknown clocks and builds.
            remaining = []
            for gap in gaps:
                options = build_options(gap['mapId'], pool, builds, windows, max(margins))
                if not any(options & build_options(k, pool, builds, windows, max(margins))
                           for k in gap['unverified']):
                    remaining.append(dict(mapId=gap['mapId'], kind=gap['kind']))
            item['gapsWithoutLeadInExtendedWindow'] = remaining
    return dict(series=decisions, statusCounts=Counter(v['status'] for v in decisions.values()),
                replayReviewIds=ready, possibleWithClockEvidenceOnly=clock_only,
                possibleMetadataLeadsByMarginHours=leads)


def reconstruct(provider):
    plan, guard = read_pinned(*PLAN), read_pinned(WORK / 'guard.json', GUARD_SHA)
    parent = read_pinned(EVIDENCE / 's3-04-h3-1win-calibration.json', PARENT)
    require(guard['inventory'] == read_pinned(*GUARD)['inventory']
            and digest(''.join(guard['revisions']).encode()) == parent['guard']['revisionListSha256']
            and digest(canonical(guard['revisions']).rstrip()) == plan['exposure']['revisionListSha256']
            and plan['inputs']['pc1-1win-calibration.json'] == PARENT
            and digest(PINS.read_bytes()) == parent['inputs']['sourcePins'], 'Changed registry or calibration')
    src, peer = load_sources(), peer_reports()
    require(not src['h2']['independentTest'] and not src['h2']['syntheticOnly'], 'Wrong H2 partition')
    paired, _ = inventory(src, provider, {})
    primary = {json.loads(k)[1]: g for k, g in paired.items() if g['leagueId'] == LEAGUE}
    path, sha = BRACKETS[LEAGUE]
    groups, outside, incomplete = reconcile(read_pinned(provider / path, sha), primary, peer,
                                            plan['archiveCoverage']['ewcWholeSeries'])
    require(all(not exposed(guard['inventory'], sid, ids) for sid, ids in outside.items())
            and groups[ASSIGNED]['maps'] == plan['recommendedFirst']['targetMapIds']
            and ASSIGNED == plan['recommendedFirst']['seriesId'], 'Review queue ownership or new exposure')
    mode = peer['1119248-mode-audit']
    games = mode['opendotaProjections']
    require(mode['verdict'] == 'confirmed_outside_current_captains_mode_series_scope'
            and [g['matchId'] for g in games] == groups[mode['seriesId']]['maps']
            and [g['gameMode'] for g in games] == [1, 2], 'Different mode evidence')
    splits = protected_splits(provider, src, {LEAGUE})
    held = partition(groups, guard['inventory'], splits, parent, {mode['seriesId']})
    files = read_pinned(*SOURCES)['receipts']

    def archived(name):
        return read_pinned(FIRST / name, files[name])

    pool, origins = drafts(groups, held, index(src['history']['maps']), archived('pro-drafts-week.json'),
                           archived('opendota-8892836635.json'))
    builds, clocks = observations(src, peer, pool, parent, guard['observedAt'])
    windows = planning_windows(peer)
    margins = [plan['searchMethod'][k] for k in ('baseMarginHours', 'extendedMarginHours')]
    result = assess(groups, held, pool, builds, clocks, windows, margins)
    control = peer['1118397-dire-history']
    repeated = result['series'][control['seriesId']]
    require(repeated['mapIds'] == control['targetMapIds'] and repeated['status'] == 'processing_gap'
            and repeated['firstGap']['mapId'] == control['unresolvedTargetMapId']
            and repeated['firstGap']['kind'] == 'direAlly', 'Earlier peer control changed')
    report = dict(format='h3-archive-clock-screen-v1', scope='retrospective_ewc_replay_planning_only',
                **result, historyRows=len(pool), draftSources=origins, verifiedBuilds=builds, processing=clocks,
                archiveDatesUsedForPlanningOnly=True, originCounts=Counter(v['origin'] for v in groups.values()),
                outsidePeerArchive=outside, incompleteBracketRows=incomplete,
                inputs=dict(pc2Plan=PLAN[1], peerReports=PEER_PINS, bracket=sha, sourcePins=parent['inputs']['sourcePins'],
                            manifest=MANIFEST[1], parent=PARENT, openers=OPENERS, supplements=SOURCES[1],
                            early=EARLY, july11=JULY11, july17=JULY17, exposure=GUARD_SHA,
                            observedAt=guard['observedAt'], revisions=len(guard['revisions'])),
                verifiedCommon=parent['verifiedCommon'], calibrationMapsAdded=0, remainingMaps=parent['remainingMaps'],
                liveIndependentClaimsVerified=False, targetOutcomesIncluded=False, scoringPerformed=False,
                trainingPerformed=False, independentEvaluation=False, deployable=False)
    return report, pool, windows


def build(provider=Path('../dotaanalitic/.tools')):
    return reconstruct(provider)[0]


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Unexpected EWC screen revision')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(statusCounts=result['statusCounts'], sha256=REPORT_SHA)))
