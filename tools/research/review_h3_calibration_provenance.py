"""Trace the effective H3 calibration to pinned packets, OpenDota and Valve. Offline only."""
import argparse
from collections import defaultdict
import io
import json
from pathlib import Path
import zipfile

from audit_h3_expansion import PINS, digest, index, load_sources
from build_h3_development_tables import EVIDENCE, micros
from collect_h3_replay_batch import canonical, digest as fingerprint, require
import h3_calibration_sources as evidence
import review_h3_1win_pair_proof as prior
import review_h3_calendar_coverage as cal
import review_h3_ewc_1118590 as last
import review_h3_ewc_transfer as transfer
from review_h3_late_pilot_builds import read_pinned
import review_h3_tier1_calibration as tier

WORK = Path('.tools/h3-calibration-provenance')
GUARD = 'f8a2d88cdd6ce9f7e9628ff997cfcaf5d997eef10e7c753e69630a61036ce159'
REPORT_SHA = '2feef9e9aa3d35da1a8e4c36f802070c42a56b5ad690de2ae2e2dfb3c5d1815e'


def history_packets(sources, leagues):
    """Cover both the local history and all five additions from the frozen EWC extensions."""
    archive = index(sources['history']['maps'])
    data = (tier.PC2/'handoff.zip').read_bytes()
    require(digest(data) == transfer.ARCHIVE, 'Changed EWC handoff')
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        group = json.loads(z.read('ewc/h3-context-projection-r1.json'))['donors']
    packet = last.read_packet()['h3-context-projection-r1']['donors']
    name = f'opendota-{tier.DONOR}.json'
    pin = read_pinned(*tier.MANIFEST)['receipts'][name]
    raw = read_pinned(tier.CACHE/name, pin)
    league = str(raw['leagueid'])
    require(str(raw['match_id']) == tier.DONOR and raw['league']['tier'] == leagues[league]['tier']
            and raw['game_mode'] == 2 and raw['lobby_type'] == 1, 'Wrong earlier EWC receipt')
    earlier = dict(matchId=tier.DONOR, seriesId=str(raw['series_id']), leagueId=league,
                   startedAtUs=str(raw['start_time'] * 10**6),
                   completedAtUs=str((raw['start_time'] + raw['duration']) * 10**6),
                   isPro=raw['league']['tier'] in ('professional','premium'))
    return (dict(archive=archive, ewcTransfer=group, ewc1118590=packet, earlierTarget={tier.DONOR:earlier}),
            dict(archive=json.loads(PINS.read_bytes())['history']['sha256'], ewcTransfer=transfer.ARCHIVE,
                 ewc1118590=last.PAIR[1], earlierTarget=pin))


def dependencies(rows, leagues, games, native, by_map, packets, splits):
    targets, used, series = {}, defaultdict(set), {}
    for row in rows:
        mid = row['matchId']
        game = evidence.confirmed_game(mid, leagues, games)
        sid = game['series']
        group = native[game['league']][sid]['mapIds']
        cutoff = games[group[0]]['start'] * 10**6
        history = row['historyIds']
        require(mid not in targets and row['seriesKey'] == tier.series_key(sid)
                and micros(row['startedAt']) == game['start'] * 10**6
                and row['featureHistoryCutoffAtUs'] == str(cutoff)
                and history and len(set(history)) == len(history), f'Changed dependency {mid}')
        targets[mid] = sid
        item = series.setdefault(sid, dict(mapIds=[], historyIds=history, cutoffAtUs=str(cutoff)))
        require(item['historyIds'] == history, f'History differs within {sid}')
        item['mapIds'].append(mid)
        for hid in history:
            evidence.check_history(hid, sid, cutoff, leagues, games)
            used[hid].add(sid)

    facts = {}
    for mid in sorted(targets.keys() | used.keys()):
        game = games[mid]
        league, sid = game['league'], game['series']
        node = native[league][sid]
        require(by_map.get(mid) == sid and mid in node['mapIds'] and node['nodeGroupId']
                and node['nativeType'] == game['seriesType'], f'Valve series mismatch {mid}')
        if mid in targets:
            require(node['mapIds'] == series[sid]['mapIds'], f'Incomplete target series {sid}')
        receipts = []
        if mid in used:
            for name, packet in packets.items():
                if mid in packet:
                    evidence.check_packet_map(mid, packet[mid], game, history=True)
                    receipts.append(name)
            require(receipts, f'Missing source packet {mid}')
        facts[mid] = dict(seriesId=sid, leagueId=league, tier=leagues[league]['tier'],
                          valveNodeGroupId=node['nodeGroupId'], startedAtUnix=game['start'],
                          completedAtUnix=game['end'], target=mid in targets, historyPackets=receipts,
                          usedBy=sorted(used.get(mid, ())), protectedGroups=cal.memberships(splits,sid,node['mapIds']))
    return series, facts


def missing_exposure(facts, inventory):
    registered = set(inventory['mapIds'])
    covered = set(inventory['openDotaSeriesIds'])
    missing = defaultdict(list)
    for mid, fact in facts.items():
        sid = fact['seriesId']
        if mid not in registered or sid not in covered:
            require(not fact['target'] and fact['usedBy'] and mid not in registered and sid not in covered,
                    'Review target or partial exposure')
            missing[sid].append(mid)
    return dict(missing)


def build(provider=Path('../dotaanalitic/.tools')):
    table = prior.effective_calibration()
    guard = read_pinned(WORK/'guard.json', GUARD)
    previous = prior.receipt('guard')
    require(all(previous[k] == guard[k] for k in ('inventory','revisions')), 'Reconcile registry changes')
    sources = load_sources()
    page = read_pinned(cal.WORK/'calendar.json', cal.PAGE_SHA)
    leagues, games = cal.calendar(cal.explorer_rows(page, cal.query()))
    inventory = read_pinned(EVIDENCE/'s3-04-h3-tier1-calibration-extension.json', cal.INVENTORY)
    native, by_map = cal.brackets(provider, inventory, games)
    packets, pins = history_packets(sources, leagues)
    splits = cal.protected_splits(provider, sources, {'19785','19719'})
    series, facts = dependencies(table['rows'], leagues, games, native, by_map, packets, splits)
    history = {k for k,v in facts.items() if v['usedBy']}
    targets = {k for k,v in facts.items() if v['target']}
    overlap = {k:v['protectedGroups'] for k,v in facts.items() if v['protectedGroups']}
    affected = sorted({sid for k in overlap for sid in facts[k]['usedBy']})
    require(len(targets) == 42 and len(series) == 21 and len(history) == 26 and len(facts) == 63
            and not targets.intersection(overlap) and affected == ['1130710']
            and overlap == {'8946386614':['originalMapTest'], '8946552436':['originalMapTest']},
            'Review calibration scope and earlier evaluation dependencies')
    totals = {}
    for league in ('19785','19719'):
        ids = {k for k,v in facts.items() if v['leagueId'] == league}
        totals[league] = dict(tier=leagues[league]['tier'], targets=len(ids & targets), history=len(ids & history))
    return dict(format='h3-calibration-provenance-v1', scope='retrospective_development_inputs_only',
                inputs=dict(effectiveTable=prior.win.PARENT[1], correction=prior.REPORT_SHA,
                            openDotaCalendar=cal.PAGE_SHA, calendarFetchedAt=page['fetchedAt'],
                            bracketInventory=cal.INVENTORY, valve=inventory['inputs']['brackets'],
                            protectedSplits=prior.win.PROTECTION, packets=pins, exposure=GUARD),
                verifiedCommon=table['verifiedCommon'], minimumMaps=50, remainingMaps=50-len(targets),
                uniqueMaps=len(facts), historyMaps=len(history), earlierTargets=sorted(targets & history),
                historyLinks=sum(len(r['historyIds']) for r in table['rows']),
                seriesLinks=sum(len(r['historyIds']) for r in series.values()), leagues=totals,
                series=series, maps=facts, unconfirmedHistoryIds=[], earlierStudyOverlap=overlap,
                sensitivityOnly=dict(excludedSeries=affected, wholeSeries=len(series)-len(affected),
                                     maps=sum(len(r['mapIds']) for s,r in series.items() if s not in affected)),
                exposureBefore=dict(observedAt=guard['observedAt'], revisions=len(guard['revisions']),
                                    revisionsSha256=digest(''.join(guard['revisions']).encode()),
                                    missingBySeries=missing_exposure(facts, guard['inventory'])),
                targetOutcomesIncluded=False, calibrationChanged=False, strictEligibleMaps=0,
                trainingPerformed=False, scoringPerformed=False, independentEvaluation=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    result = build()
    require(fingerprint(result) == REPORT_SHA, 'Changed calibration audit')
    with args.output.open('xb') as f:
        f.write(canonical(result))
    print(json.dumps(dict(**result['verifiedCommon'], historyMaps=result['historyMaps'], sha256=REPORT_SHA)))
