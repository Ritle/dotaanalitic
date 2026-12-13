"""Verify archived H3 training batches against the pinned request queue."""
import argparse
from dataclasses import dataclass
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import describe_batches, recovery_rows
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import REPORT as BIRMINGHAM_PATH, add_observations, training_whole_series
from review_h3_birmingham_6725_batch import BUILD, LEAGUE
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts, required_clocks
from review_h3_first_batches import audit_rows, review_batches
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7_6724 import EIGHTH, REPORT as QUEUE_PATH, training_context


QUEUE = (QUEUE_PATH, 'bae8a829df9f421f8fdbbd99f967931b2edee92125000ee1ab9dad49b8bbe29c')
BIRMINGHAM = (BIRMINGHAM_PATH, '0c8790f6aaf3b8d18201cff0be0a8e69c8acc152bf517bae4f22ac6a455945ab')
CACHE = Path('.tools/h3-birmingham-6725-follow-up')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-6725-follow-up.json')
FIRST = (REPORT, '781557a0e9df5a32d6ed8e8691c18969e9d13ada03272b0d735f5d8f9ea5d2eb')
SECOND = (Path('docs/evidence/s3-04-h3-birmingham-6725-second.json'),
          '7b1dc84aa3d87990a5b49a4bdc60659d609d1b946517c0e0e92676d262df2070')
THIRD = (Path('docs/evidence/s3-04-h3-birmingham-6725-third.json'),
         '283961a50d7c367a334eef0e201afd9e30ae78de25d0d88540302495da80d788')
FOURTH = (Path('docs/evidence/s3-04-h3-birmingham-6725-fourth.json'),
          '4078ce43827b6d72c5daf8cfd06082e22988cd2f969cb06ee7a3cc8b36aef462')
FIFTH = (Path('docs/evidence/s3-04-h3-birmingham-6725-fifth.json'),
         'cf8d889505a0c38a3959a97aa2457022f8e9f002dd4651e385759435799dfc54')


@dataclass(frozen=True)
class Packet:
    plan: tuple[Path, str]
    series: tuple[str, ...]
    headers: int
    clocks: tuple[str, ...]
    cache: Path
    output: Path
    format: str
    older: tuple[tuple[Path, str], ...] = ()
    league: str = LEAGUE
    build: str = BUILD
    next_plan_key: str = 'nextBirminghamPlan'


PACKETS = {
    'first': Packet(QUEUE, ('1078096', '1078098', '1078247'), 5, ('8739952615',), CACHE, REPORT,
                    'h3-birmingham-6725-follow-up-v1'),
    'second': Packet(FIRST, ('1078098', '1078246', '1078322'), 3, ('8739610783', '8740958775', '8741100481'),
                     Path('.tools/h3-birmingham-6725-second'),
                     SECOND[0],
                     'h3-birmingham-6725-second-v1'),
    'third': Packet(SECOND, ('1078246', '1078184', '1078249'), 2, ('8739958658', '8740113631', '8740635173'),
                    Path('.tools/h3-birmingham-6725-third'),
                    THIRD[0],
                    'h3-birmingham-6725-third-v1', older=(FIRST,)),
    'fourth': Packet(THIRD, ('1078321', '1078249', '1078246'), 3, ('8739662427', '8741190380'),
                     Path('.tools/h3-birmingham-6725-fourth'),
                     FOURTH[0],
                     'h3-birmingham-6725-fourth-v1', older=(FIRST, SECOND)),
    'fifth': Packet(FOURTH, ('1078249', '1078175', '1078246'), 3, ('8739563995', '8740872359', '8740943610'),
                    Path('.tools/h3-birmingham-6725-fifth'),
                    FIFTH[0],
                    'h3-birmingham-6725-fifth-v1', older=(FIRST, SECOND, THIRD)),
    'blast6': Packet(FIFTH, ('1061833', '1061851', '1061902'), 5, ('8678301907', '8678680298'),
                     Path('.tools/h3-blast6-6697-follow-up'),
                     Path('docs/evidence/s3-04-h3-blast6-6697-follow-up.json'),
                     'h3-blast6-6697-follow-up-v1', older=(FIRST, SECOND, THIRD, FOURTH),
                     league='19099', build='6697', next_plan_key='nextBlast6Plan'),
}


def training_events(state, rows, builds, clocks, profiles):
    ready = {mid for mid, row in rows.items() if row['complete']}
    return rank_events(dict(maps=state['targets']), read_pinned(*EVENTS), state['sources'], builds, clocks, ready,
                       state['membership'], windows=('train',), verified_client_profiles=profiles)


def review(mode, root, packet=PACKETS['first']):
    state, builds, clocks, profiles, _ = training_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    frozen = read_pinned(*packet.plan)
    require(state['sourcePinsSha256'] == frozen['sourcePinsSha256'], 'Training corpus changed')
    league, build = packet.league, packet.build
    planned, = [b for b in frozen['trainingBatches'] if b['leagueId'] == league and b['buildHypothesis'] == build]
    header_ids = planned['headerIds']
    require(planned['window'] == 'train' and tuple(json.loads(key)[1] for key in planned['series']) == packet.series
            and len(header_ids) == len(set(header_ids)) == packet.headers and not planned['missingHeaderReceipts']
            and tuple(planned['plannedClockIds']) == packet.clocks, 'Training request budget changed')
    inputs = {**frozen['inputs'], packet.plan[0].as_posix(): packet.plan[1]}
    if packet.plan != QUEUE:
        for pin in packet.older:
            prior = read_pinned(*pin)
            require(prior['sourcePinsSha256'] == state['sourcePinsSha256']
                    and inputs.get(pin[0].as_posix()) == pin[1], 'Training observation chain changed')
            add_observations(prior, builds, clocks)
        add_observations(frozen, builds, clocks)
        last = frozen
        next_plan = frozen.get(packet.next_plan_key)
        if next_plan is None:
            _, rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
            require(training_whole_series(state, rows) == last['trainingWholeSeries']['after'],
                    'Training coverage baseline changed')
            next_plan, = [event for event in training_events(state, rows, builds, clocks, profiles)
                          if event['providerLeagueId'] == league]
        prior_batch, = [b for b in next_plan['batches'] if b['buildHypothesis'] == build]
        groups = prior_batch['batch']
    else:
        prior, last = (read_pinned(*pin) for pin in (BIRMINGHAM, EIGHTH))
        require(prior['sourcePinsSha256'] == state['sourcePinsSha256'], 'Birmingham corpus changed')
        groups = [prior['nextBirmingham']['seriesPlans'][key] for key in planned['series']]
        inputs[BIRMINGHAM[0].as_posix()] = BIRMINGHAM[1]
    require({mid for group in groups for mid in group['newHeaderIds']} == set(header_ids)
            and {mid for group in groups for mid in group['historyToVerify'].values()} == set(packet.clocks)
            and [group['series'] for group in groups] == planned['series']
            and all(group['targets'] == state['membership'][group['series']]['sourceMapIds']
                    and state['membership'][group['series']]['status'] == 'complete_map_list'
                    for group in groups), 'Training target membership or request plan changed')
    batch = dict(buildHypothesis=build, batch=groups, headerIds=header_ids, clockIds=list(packet.clocks))
    locators = {mid: archived_replay_url(maps[mid], int(league), archive_root=root) for mid in header_ids}
    if mode == 'capture':
        capture(maps, locators, packet.cache)
    receipts, hashes = {}, {}
    load_receipts(packet.cache, header_ids, receipts, hashes)
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks,
                             verified_client_profiles=profiles)
    if mode in ('capture', 'clocks'):
        return needed
    require({path.stem for path in packet.cache.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(packet.cache, ('stratz-' + mid for mid in needed), receipts, hashes)

    baseline = {window: value['after'] for window, value in last['windows'].items()}
    origins = {mid: dict(url=url, sourceSha256=maps[mid]['receiptSha256']) for mid, url in locators.items()}
    event = dict(providerLeagueId=league, window='train', batches=[batch])
    report, before, after = review_batches(
        dict(events=[event], sourcePinsSha256=state['sourcePinsSha256']), receipts, sources, builds, clocks,
        origins, [read_pinned(*BRACKETS)[league]], baseline, inputs,
        report_format=packet.format, check_score=True, versions={league: {build: 183}},
        verified_client_profiles=profiles)
    for group in report['targetSeries']:
        require(group['valveMembership'] == state['membership'][group['seriesKey']], 'Training series changed')
    initial = training_whole_series(state, before)
    require(initial == frozen['trainingWholeSeries']['after'], 'Training coverage baseline changed')
    require(all(after[mid]['window'] == 'train' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside training')

    events = training_events(state, after, builds, clocks, profiles)
    recovery = recovery_rows(events, maps, [], root)
    report.update(trainingWholeSeries=dict(before=initial, after=training_whole_series(state, after)),
                  requestPlan=planned, replayRequests=len(header_ids), stratzRequests=len(needed), receiptSha256=hashes,
                  trainingBatches=describe_batches(events, recovery))
    report[packet.next_plan_key] = next(e for e in events if e['providerLeagueId'] == league)
    if mode == 'write':
        save(packet.output, report)
    else:
        require(report == json.loads(packet.output.read_bytes()), 'Published training report differs')
    return dict(trainingWholeSeries=report['trainingWholeSeries'], newlyCoveredMaps=report['newlyCoveredMaps'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--batch', choices=PACKETS, default='first')
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(review(args.mode, args.archive_root, PACKETS[args.batch])))
