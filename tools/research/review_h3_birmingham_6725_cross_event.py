"""Verify two timely Premier Series history maps for three Birmingham training series."""
import argparse
from collections import Counter
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import PINS, digest, index, load_sources
from plan_h3_after_1072296 import REVISION
from plan_h3_after_1088795 import verify_boundaries
from review_h3_blast6_6694 import verify_locator
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require
from review_h3_wallachia7_8719282248 import ROOT, pairs, utc
from review_h3_wallachia7_cross_event_6719 import SLOTS


QUEUE = (
    ROOT / 'docs/evidence/s3-04-h3-training-follow-up-after-1072296.json',
    'fe6ef55f42abbc15b5a961441f2127c4ab8ea7361c7874b396122c657698f96d',
)
BIRMINGHAM_BRACKET = (
    Path('.tools/h2-membership-valve-20261123/19422.json'),
    '6f72351bda90ce451ba05f45e2743ab7354be378c2f7587d1336ee446f901b98',
)
BIRMINGHAM, PREMIER, BUILD = 19422, 19255, '6725'
CLOCK_IDS = ('8732455100', '8737018987', '8738165947', '8736709181', '8737736483', '8738243757')
DONORS = {
    '1078097': '8732455100',
    '1078175': '8736709181',
    '1078248': '8732455100',
}
PUBLISHED = {
    'premierPlayIn': 'https://liquipedia.net/dota2/NarodCast/PREMIER_SERIES/1/Play-In',
    'premierSchedule': 'https://dotafuel.com/tournaments/premier-series-2026/matches',
}
FILES = {
    'explorer-6725-index.json': '38783ca73319cc3689ef47ff896148364c9104e0a95e3e4b916c94c00b5893f4',
    'explorer-6725-drafts.json': '322eb3353ca3591ff1c476d251339f8c86fe03f95a8d12a2531dd9b27e359a50',
    'stratz-clocks-01.json': 'aa02433bde60bf0c2dee04498ced1d4808933735cc4590dc5d4ed76875df8035',
    'valve-league-19255.json': '03708a892c9991a7e767455b5741027274dc7c8c3d5107a034071bd26edce0d3',
    'od-8732455100.json': 'f30c26d4007e103db4895a14f8a689238f9658051ec18ce1e81c329fb3eecf8d',
    'od-8736709181.json': 'f7bd9e17a0a41b891991bee63ecf98e98006a0265d2d93f8458642918c4fbb3f',
    'replay-8732455100.json': 'f788f7bdf3d26e0b3b4c028952355d6c9b41b61f120736e5b3c9fabf0a3075fc',
    'replay-8736709181.json': 'b9f5b182d37bb9322a1fda8ebb95b52bb317d8d7e529cc5d3257690763b8e118',
}


def explorer_rows(receipt):
    rows = json.loads(receipt['body'])['rows']
    require(receipt['endpoint'] == 'https://api.opendota.com/api/explorer' and receipt['status'] == 200
            and digest(receipt['body'].encode()) == receipt['sha256']
            and rows and all(row['total'] == len(rows) for row in rows), 'Incomplete Explorer response')
    return rows


def inventory(receipts, sources, maps, scan):
    start, end = [int(datetime.fromisoformat(scan[key]).timestamp()) for key in ('searchFrom', 'untilExclusive')]
    rows = explorer_rows(receipts['explorer-6725-index.json'])
    entries = index([{**row, 'matchId': row['match_id']} for row in rows])
    require(len(entries) == len(rows) and all(row['lobby_type'] == 1
            and start <= row['start_time'] < row['start_time'] + row['duration'] < end for row in rows),
            'Explorer index crosses the requested window')
    internal_league = scan['targetLeagueId']
    meta = index(sources['meta'])
    birmingham = {mid for mid, row in entries.items() if row['leagueid'] == BIRMINGHAM}
    frozen = {mid for mid, row in maps.items() if meta[mid]['leagueId'] == internal_league
              and start * 10**6 <= int(row['startedAtUs']) < int(row['completedAtUs']) < end * 10**6}
    require(birmingham == frozen and len(frozen) == 48, 'Birmingham positive control differs')
    draft_rows = explorer_rows(receipts['explorer-6725-drafts.json'])
    drafts = {}
    for row in draft_rows:
        players = [dict(slot=s, heroId=h, kills=k)
                   for s, h, k in zip(row['slots'], row['heroes'], row['kills'], strict=True)]
        require(len(players) == 10 and set(row['slots']) == SLOTS and len(set(row['heroes'])) == 10
                and all(type(h) is int and h > 0 for h in row['heroes'])
                and all(type(k) is int and k >= 0 for k in row['kills']), 'Incomplete external draft')
        drafts[row['match_id']] = players
    require(len(drafts) == len(draft_rows) and set(drafts) == set(entries) - birmingham
            and set(drafts).isdisjoint(maps), 'External archive overlaps the frozen Birmingham corpus')
    return entries, drafts


def pair_hits(entries, drafts, needs, forbidden):
    hits = {}
    for mid, players in drafts.items():
        entry = entries[mid]
        if mid in forbidden or entry['series_id'] in (None, '', '0'):
            continue
        completed = entry['start_time'] + entry['duration']
        draft = {'players': players}
        allies = pairs(draft, False) | pairs(draft, True)
        matching = {target: sorted(needed & allies) for target, (cutoff, needed) in needs.items()
                    if completed * 10**6 < cutoff and needed & allies}
        if matching:
            hits[mid] = matching
    return hits


def scoped_map(mid, entry, players):
    start = entry['start_time']
    require(entry['leagueid'] == PREMIER and entry['tier'] == 'professional', 'Nonprofessional Premier source')
    return dict(matchId=mid, seriesId=entry['series_id'], isPro=True, startedAtUs=str(start * 10**6),
                completedAtUs=str((start + entry['duration']) * 10**6), players=players,
                receiptSha256=FILES.get(f'od-{mid}.json'))


def verify_donors(bracket, receipts, clock_maps, clocks):
    facts = {}
    for mid in sorted(set(DONORS.values())):
        donor = clock_maps[mid]
        raw = receipts[f'od-{mid}.json']
        url = verify_locator(donor, raw, league=str(PREMIER))
        replay = captured_header(mid, donor, receipts[f'replay-{mid}.json'])
        require(replay['url'] == url and replay['serverBuild'] == BUILD, 'Different Premier replay')
        native, = [s for s in bracket['series_infos'] if str(s['series_id']) == donor['seriesId']]
        membership = source_membership(bracket, set(native['match_ids']), donor['seriesId'], check_score=True)
        require(membership['status'] == 'complete_map_list' and mid in membership['sourceMapIds']
                and {native['team_id_1'], native['team_id_2']} == {raw['radiant_team_id'], raw['dire_team_id']},
                'Premier source series is incomplete or differs from OpenDota')
        facts[mid] = dict(series=membership, serverBuild=replay['serverBuild'], openDotaTier='professional',
                          processing=clocks[mid], completedAt=utc(int(donor['completedAtUs']) // 10**6),
                          sourceReceiptSha256=donor['receiptSha256'])
    return facts


def build(receipt_dir):
    queue, revision = read_pinned(*QUEUE), read_pinned(*REVISION)
    require(queue['trainingRevisionSha256'] == REVISION[1]
            and queue['sourcePinsSha256'] == revision['sourcePinsSha256'] == digest(PINS.read_bytes())
            and queue['trainingWholeSeries'] == revision['after'] == {'maps': 188, 'wholeSeries': 89}
            and queue['strictEligibleMaps'] == 0, 'Training baseline differs')
    scan = queue['nextHistoryCheck']
    require(scan['kind'] == 'scan_other_leagues' and scan['serverBuild'] == BUILD
            and {target['seriesId'] for target in scan['targets']} == set(DONORS), 'Birmingham queue scope differs')
    receipts = {name: read_pinned(receipt_dir / name, sha) for name, sha in FILES.items()}
    sources = load_sources()
    maps = index(sources['history']['maps'])
    entries, drafts = inventory(receipts, sources, maps, scan)
    partial = {row['seriesId']: row for row in queue['exact']['partlyCovered'] if row['seriesId'] in DONORS}
    needs = {}
    for target in scan['targets']:
        sid = target['seriesId']
        missing, = target['missingTargets']
        item = partial[sid]
        cutoff = int(item['cutoffAtUs'])
        require(item['build'] == BUILD and target['cutoffAt'] == utc(cutoff // 10**6)
                and min(int(maps[mid]['startedAtUs']) for mid in item['targetIds']) == cutoff,
                'Per-series history cutoff differs')
        needs[missing] = cutoff, pairs(maps[missing], True)
    hits = pair_hits(entries, drafts, needs, set(queue['excludedFromSharedHistory']))
    batch = receipts['stratz-clocks-01.json']
    payload = json.loads(batch['body'])
    require(batch['status'] == 200 and batch['url'] == 'https://api.stratz.com/graphql'
            and digest(batch['body'].encode()) == batch['sha256'] and not payload.get('errors')
            and set(payload['data']) == {'m' + mid for mid in CLOCK_IDS}, 'STRATZ batch differs')
    clock_maps, clocks, timing = {}, {}, {}
    for mid in CLOCK_IDS:
        require(mid in hits, 'A queried source has no pre-cutoff pair')
        donor = scoped_map(mid, entries[mid], drafts[mid])
        body = json.dumps({'data': {'match': payload['data']['m' + mid]}})
        clock = clock_row(donor, {**batch, 'body': body, 'sha256': digest(body.encode())}, True, league=PREMIER, version=183)
        clock_maps[mid], clocks[mid] = donor, clock
        timestamps = (clock['parsedDateTime'], clock['statsDateTime'])
        timing[mid] = dict(readyAt=utc(max(timestamps)) if None not in timestamps else None,
                           timelyForTargets=sorted(target for target in hits[mid] if processed_before(clock, needs[target][0])))
    premier, target_bracket = receipts['valve-league-19255.json'], read_pinned(*BIRMINGHAM_BRACKET)
    require(premier['info']['league_id'] == PREMIER and target_bracket['info']['league_id'] == BIRMINGHAM,
            'Different tournament bracket')
    evidence = verify_donors(premier, receipts, clock_maps, clocks)
    proposed = dict(revision['series'])
    verified = {}
    for target in scan['targets']:
        sid = target['seriesId']
        item = partial[sid]
        donor_id = DONORS[sid]
        require(target['missingTargets'][0] in timing[donor_id]['timelyForTargets'], 'Donor stats were late for the series')
        target_ids = item['targetIds']
        membership = source_membership(target_bracket, set(target_ids), sid, check_score=True)
        require(membership['status'] == 'complete_map_list' and membership['sourceMapIds'] == target_ids,
                'Birmingham target series is incomplete')
        series_key = json.dumps(['opendota', sid], separators=(',', ':'))
        require(series_key not in proposed, 'Birmingham series is already a training target')
        proposed[series_key] = target_ids
        results = {}
        for mid, prior in zip(target_ids, item['allVerifiedLeagues'], strict=True):
            history = [maps[hid] for hid in prior['historyIds']]
            require(coverage(history, maps[mid]) == prior, 'Prior Birmingham history differs')
            updated = coverage([*history, clock_maps[donor_id]], maps[mid])
            require(updated['covered'], 'Premier source does not cover the whole Birmingham series')
            results[mid] = updated
        verified[sid] = dict(targetSeriesKey=series_key, membership=membership, cutoffAt=target['cutoffAt'],
                             historySource=donor_id, targetCoverage=results)
    source_ids = {mid for donor in evidence.values() for mid in donor['series']['sourceMapIds']}
    require(source_ids.isdisjoint(maps), 'Premier source series appears in the frozen corpus')
    excluded = source_ids | set(queue['excludedFromSharedHistory'])
    boundaries, *other_boundaries = [
        verify_boundaries(sources['h2'], revision, proposed, target_series=row['targetSeriesKey'], source_ids=excluded)
        for row in verified.values()
    ]
    require(all(row == boundaries for row in other_boundaries), 'Birmingham folds disagree')
    totals = dict(maps=sum(map(len, proposed.values())), wholeSeries=len(proposed))
    require(totals == {'maps': 194, 'wholeSeries': 92}, 'Birmingham targets differ from three full series')
    counts = Counter(entries[mid]['tier'] for mid in hits)
    return dict(format='h3-birmingham-6725-cross-event-v1', scope='previously_exposed_train_only',
                queueSha256=QUEUE[1], trainingRevisionSha256=REVISION[1], trainingWholeSeries=revision['after'],
                strictEligibleMaps=0, searchWindow=[scan['searchFrom'], scan['untilExclusive']],
                archiveCoverage=dict(indexedMaps=len(entries), birminghamControl=len(entries) - len(drafts),
                                     externalDrafts=len(drafts), matchingExternalMaps=len(hits), matchesByTier=dict(counts)),
                clockScreen=timing, verifiedSources=evidence, targetSeries=verified, independentBoundaries=boundaries,
                publishedSources=PUBLISHED, receiptSha256={**FILES, BIRMINGHAM_BRACKET[0].name: BIRMINGHAM_BRACKET[1]},
                possibleTrainingRevision=totals,
                trainingRevisionCandidate=True, trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipt_dir', type=Path)
    args = parser.parse_args()
    print(json.dumps(build(args.receipt_dir), indent=2, allow_nan=False))
