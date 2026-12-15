"""Reproduce the external history search for Wallachia 7 series 1072323."""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from review_h3_blast6_6694 import verify_locator
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from review_h3_wallachia7_8719282248 import QUEUE, TARGETS, TARGET_SERIES, pairs, utc


START = 1772844021
CUTOFF = 1772990227
EPL = 18865
WBT = 17909
EPL_MAPS = ('8718859309', '8718909166')
DONOR = EPL_MAPS[1]
SLOTS = {0, 1, 2, 3, 4, 128, 129, 130, 131, 132}
INDEX_SHA = 'ed95841cf8feb967a3400e5084d2db451d2dc5ffec42a55d44bdf566a42d455e'
DRAFT_SHA = 'fadf9258601910266e641b5d3db89c0a1d57f680de3a04fdb889802ba34268f1'
BRACKETS = {
    EPL: '3b545890d4e4d137308e72643c742945aec86bf5b0ab05794d6b8574b772baa2',
    WBT: '3bab488770c0e159731381afe51a088b7f7c9cd599653fa68aea571b0effa7cc',
}
FIRST_EPL_SHA = 'd457224b2842af5cc9ed299f635b17bf58881632b93d2e48a854a8c46b88430f'
# Receipt order is OpenDota, Valve replay and STRATZ.
RECEIPTS = {
    DONOR: ('32c7bc606493263a56fe2d3ad22ccae5ea8c4bb9bf84e6ed9204838b8d2a3dc9',
            '89ed4a9b94c00201aca7984140d554986bf8e077858563c03dd3f7c77c850bae',
            '2569d0e580f6d8fafc3cf93014439b7bfc879d5df85633de686dc47aec0366b7'),
    '8719664235': ('9aa650590f0eaab570775dac5f5ac8c175baffd60158e6484f395d995889e7ae',
                   '88b5b02f6c3fbb93653e26250ad04f85dcec580231f4c69a5ed5a0828f3f59c8',
                   'a06e717713642e7c3f8b58346973c9468085b2243b0a5dd28c6102f2e5374447'),
    '8719665627': ('a7a51f1d837b285b1b6267d0d39d97b1c9ca882f77b7bcf0a60524a886aba8d7',
                   '9dd7e1ef9fb906790e2cd2057d14deadd9773b00b27e4cf13ad9267a1a7ec02c',
                   '0974849b3ea0f3d9d02eab5bf71863b5a0ea144fa9a7ecf25fa1f6b52ea54f4c'),
    '8719677615': ('90b175fa84bc7b9735c3b1c50cada2a81ee7f2dc9e5c1703b2ae7fb81cc8fd59',
                   'add6abd24a0dcb8630d48003144705278d8c9301ac120b88eba2e44269f3a05a',
                   '5028ed311100f1644c45370099187b1a454c0b2ad43690db928218c33432cff5'),
    '8719820216': ('ef271096428f085f8ff7c2e1336a4a663ce2a8a52145283df6a139a4b2928ade',
                   'fbd25f2f1bfbd92cd28007a71bfa9ff0b74805043521748b35200f4622d3f45f',
                   '1330d7d89301c550e4bdcbcbec72cdabaf76cf7923670e9a44ebcecbe5d5859a'),
    '8721146403': ('478098e11b79e3a87093015086583d9090bb6ee252933f39ad670cc76e4a9990',
                   'd4ea10d1677d85e5b87ddb8441733a49ff80c38aad839d28a37c4fac7a08cd52',
                   '260e4ca5f14496dc0ccebf2af3c526b5dbb282224370f86f4286f2577f0244d3'),
}
EPL_SOURCES = {
    'editions': 'https://eplesports.com/events/dota-2?division=6',
    'mapIds': 'https://scangoal.ru/dota2/match/yangon-galacticos-vs-cloud-rising-112766',
    'mapResults': 'https://esportsresults.com/match/dota2/1384116/yangon-galacticos-vs-cloud-rising',
}


def inventory(root, maps, meta):
    observed = read_pinned(root / 'explorer-6719-match-index.json', INDEX_SHA)
    entries = index([{**row, 'matchId': row['match_id']} for row in observed['rows']])
    require(len(entries) == observed['rowCount'] == 137 and all(m['lobby_type'] == 1
            and START <= m['start_time'] < m['start_time'] + m['duration'] < CUTOFF for m in entries.values()),
            'Unexpected tournament archive window')
    local = {mid for mid, m in maps.items() if meta[mid]['leagueId'] == '3912'
             and START * 10**6 <= int(m['startedAtUs']) < int(m['completedAtUs']) < CUTOFF * 10**6}
    require(local == {mid for mid, row in entries.items() if row['leagueid'] == 19435} and len(local) == 34,
            'Wallachia positive control differs')
    external = read_pinned(root / 'explorer-6719-other-drafts.json', DRAFT_SHA)
    rows = defaultdict(list)
    for row in external['rows']:
        rows[row['match_id']].append({'slot': row['player_slot'], 'heroId': row['hero_id'], 'kills': row['kills']})
    require(set(rows) == set(entries) - local and len(rows) == 103 and external['rowCount'] == 1030
            and all(len(p) == 10 and {q['slot'] for q in p} == SLOTS
                    and len({q['heroId'] for q in p}) == 10
                    and all(type(q['kills']) is int and q['kills'] >= 0 for q in p) for p in rows.values()),
            'External drafts are incomplete')
    return entries, rows


def validate_candidate(data, mid, meta, picks, bracket, cutoff):
    od_sha, replay_sha, clock_sha = RECEIPTS[mid]
    od = read_pinned(data / f'od-{mid}.json', od_sha)
    league = meta['leagueid']
    start = meta['start_time']
    row = dict(matchId=mid, seriesId=meta['series_id'], isPro=True, startedAtUs=str(start * 10**6),
               completedAtUs=str((start + meta['duration']) * 10**6), receiptSha256=od_sha, players=picks)
    url = verify_locator(row, od, league=str(league))
    replay = captured_header(mid, row, read_pinned(data / f'replay-{mid}.json', replay_sha))
    require(replay['url'] == url and replay['serverBuild'] == '6719', 'Different replay locator or build')
    clock = clock_row(row, read_pinned(data / f'stratz-{mid}.json', clock_sha), True, league=league, version=183)
    info, = [s for s in bracket['series_infos'] if str(s['series_id']) == row['seriesId']]
    require(info['start_time'] == start and info['match_ids'] == [mid]
            and {info['team_id_1'], info['team_id_2']} == {od['radiant_team_id'], od['dire_team_id']}
            and source_membership(bracket, {mid}, row['seriesId'])['status'] == 'ambiguous_or_missing_bracket_node',
            'Different Valve series data')
    timestamps = (clock['parsedDateTime'], clock['statsDateTime'])
    ready = utc(max(timestamps)) if all(type(t) is int for t in timestamps) else None
    return row, od, dict(leagueId=league, openDotaTier=meta['tier'], nativeSeriesId=row['seriesId'],
                         seriesType=info['series_type'], valveMapIds=info['match_ids'], serverBuild='6719',
                         readyAt=ready, timely=processed_before(clock, cutoff),
                         opendotaSha256=od_sha, replaySha256=replay_sha, stratzSha256=clock_sha)


def confirm_epl(data, donor, entries, bracket):
    first = read_pinned(data / f'od-{EPL_MAPS[0]}.json', FIRST_EPL_SHA)
    expected = [(1634, 22, 12, True, 'Yangon Galacticos', 'Cloud Rising'),
                (4341, 35, 34, False, 'Cloud Rising', 'Yangon Galacticos')]
    rosters = []
    for raw, mid, result in zip((first, donor), EPL_MAPS, expected, strict=True):
        require(str(raw['match_id']) == mid and raw['leagueid'] == EPL and raw['series_type'] == 1
                and (raw['duration'], raw['radiant_score'], raw['dire_score'], raw['radiant_win'],
                     raw['radiant_team']['name'], raw['dire_team']['name']) == result
                and raw['start_time'] == entries[mid]['start_time'], 'Public EPL map result differs from the archive')
        roster = {}
        for side in ('radiant', 'dire'):
            name = raw[f'{side}_team']['name']
            accounts = {p['account_id'] for p in raw['players'] if (p['player_slot'] >= 128) == (side == 'dire')}
            require(len(accounts) == 5 and all(type(player) is int and player > 0 for player in accounts),
                    'Incomplete EPL roster')
            roster[name] = accounts
        require(set(roster) == {'Yangon Galacticos', 'Cloud Rising'} and not set.intersection(*roster.values()),
                'Unexpected EPL teams or overlapping accounts')
        rosters.append(roster)
    native = [str(row['series_id']) for row in (first, donor)]
    require(rosters[0] == rosters[1] and native == ['1071746', '1071757']
            and first['start_time'] + first['duration'] < donor['start_time']
            and all(any(str(s['series_id']) == sid and s['match_ids'] == [mid] for s in bracket['series_infos'])
                    for sid, mid in zip(native, EPL_MAPS, strict=True)), 'Different EPL series identity or chronology')
    return dict(mapIds=list(EPL_MAPS), nativeSeriesIds=native, sameFiveAccountsPerTeam=True, bestOf=3,
                winner='Yangon Galacticos', score=[2, 0], firstMapOpenDotaSha256=FIRST_EPL_SHA,
                publicSources=EPL_SOURCES)


def build(root):
    queue = read_pinned(*QUEUE)
    require(queue['trainingWholeSeries'] == {'maps': 183, 'wholeSeries': 87} and queue['strictEligibleMaps'] == 0
            and queue['sourcePinsSha256'] == digest(PINS.read_bytes()), 'Training baseline differs')
    queued, = [row for row in queue['exact']['partlyCovered'] if row['seriesId'] == TARGET_SERIES]
    require(queued['targetIds'] == list(TARGETS) and int(queued['cutoffAtUs']) == CUTOFF * 10**6
            and queued['build'] == '6719', 'Wallachia target scope differs')
    sources = load_sources()
    maps = index(sources['history']['maps'])
    entries, drafts = inventory(root, maps, index(sources['meta']))
    target_pairs = pairs(maps[TARGETS[1]], True)
    hits = {mid: sorted(target_pairs & (pairs({'players': players}, False) | pairs({'players': players}, True)))
            for mid, players in drafts.items()}
    hits = {mid: value for mid, value in hits.items() if value}
    require(len(hits) == 18 and {mid for mid in hits if entries[mid]['tier'] == 'professional'}
            == set(RECEIPTS) - {DONOR} and hits[DONOR] == [(15, 145)], 'External candidate shortlist differs')
    brackets = {league: read_pinned(root / f'external-6719-valve-league-{league}.json', checksum)
                for league, checksum in BRACKETS.items()}
    require(all(data['info']['league_id'] == league for league, data in brackets.items()), 'Wrong league archive')
    data = root / 'external-6719-receipts'
    facts, observed = {}, {}
    for mid in RECEIPTS:
        league = entries[mid]['leagueid']
        row, raw, evidence = validate_candidate(data, mid, entries[mid], drafts[mid], brackets[league], CUTOFF * 10**6)
        facts[mid] = {'pairsForTarget': hits[mid], **evidence}
        observed[mid] = row, raw
    donor, details = observed[DONOR]
    require(facts[DONOR]['timely'] and sum(facts[mid]['timely'] for mid in facts if mid != DONOR) == 3,
            'Different timely source count')
    epl_series = confirm_epl(data, details, entries, brackets[EPL])
    result = {}
    for mid, previous in zip(TARGETS, queued['allVerifiedLeagues'], strict=True):
        target = maps[mid]
        history = [maps[mid] for mid in previous['historyIds']]
        require(coverage(history, target) == previous, 'Baseline history coverage differs')
        updated = coverage([*history, donor], target)
        require(updated['covered'], 'EPL map does not close whole-series coverage')
        result[mid] = dict(before=previous, withEplHistory=updated)
    counts = Counter((row['leagueid'], row['league_name'].strip(), row['tier']) for row in entries.values())
    return dict(format='h3-wallachia7-cross-event-6719-v1', scope='previously_exposed_train_only',
                queueSha256=QUEUE[1], trainingWholeSeries=queue['trainingWholeSeries'], strictEligibleMaps=0,
                window=[utc(START), utc(CUTOFF)], targetSeriesId=TARGET_SERIES,
                archiveSha256={'index': INDEX_SHA, 'otherDrafts': DRAFT_SHA, 'valveLeagues': BRACKETS},
                tournamentMapCounts=[dict(leagueId=league, name=name, tier=tier, maps=count)
                                     for (league, name, tier), count in sorted(counts.items())],
                externalPairHits={mid: dict(leagueId=entries[mid]['leagueid'], pairs=pairs)
                                  for mid, pairs in sorted(hits.items())},
                verifiedSources=facts, eplSeries=epl_series, draftCoverage=result,
                trainingRevisionCandidate=True, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive_root', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.archive_root), indent=2, allow_nan=False))
