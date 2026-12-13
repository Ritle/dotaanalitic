"""Verify late Wallachia 7 training batches against their frozen request plans."""
import argparse
from dataclasses import dataclass
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_receipt_recovery import recovery_state
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import add_observations, training_whole_series
from review_h3_birmingham_build import archived_replay_url
from review_h3_development_checkpoint import PINS, training_observations
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts, required_clocks
from review_h3_first_batches import review_batches
from review_h3_late_pilot_builds import read_pinned, require, save
from review_h3_wallachia7 import BRACKETS
from review_h3_wallachia7_training_batch import REPORT as PREVIOUS


PLAN = (PREVIOUS, '7ce580ebf5bb5799e82990cb973ff7ae7565ba4f464cf2f60a0dd666c9fa69a0')
BUILD = '6719'
CACHE = Path('.tools/h3-wallachia7-6719-follow-up')
REPORT = Path('docs/evidence/s3-04-h3-wallachia7-training-follow-up.json')
THIRD = Path('docs/evidence/s3-04-h3-wallachia7-training-third.json')
FOURTH = Path('docs/evidence/s3-04-h3-wallachia7-training-fourth.json')
FIFTH = Path('docs/evidence/s3-04-h3-wallachia7-training-fifth.json')
SIXTH = Path('docs/evidence/s3-04-h3-wallachia7-training-sixth.json')
SEVENTH = Path('docs/evidence/s3-04-h3-wallachia7-training-seventh.json')
SECOND_PIN = (REPORT, '3c86d5daf98e31739097062a19a1c99ffcd3bc57f5f51fa376f6462accb481cf')
THIRD_PIN = (THIRD, 'f103da87361b89c6edb59b6cc7916f8d82bca129af3324aa01661ace9ffa06f0')
FOURTH_PIN = (FOURTH, 'cedbc04170da10121a5070c1c7ebdc24e56d127ef50601cca488c26d35c2ba0d')
FIFTH_PIN = (FIFTH, 'ef02d0d475a65ce41d4b3fa698edc75381684cd52083e682e473bcd9c58f98d7')
SIXTH_PIN = (SIXTH, '2aaa70fddbeef6810d04033feed7ac581eb532a64c74877c567409f5d78c464a')
SEVENTH_PIN = (SEVENTH, '8730ded6f99add3761c5070f05a619aea104092c7118029abf622303c1df36bf')


@dataclass(frozen=True)
class Packet:
    prior: tuple[tuple[Path, str], ...]
    cache: Path
    output: Path
    format: str
    builds: tuple[str, ...] = (BUILD,)


PACKETS = {
    'second': Packet((PLAN,), CACHE, REPORT, 'h3-wallachia7-training-follow-up-v1'),
    'third': Packet(
        (PLAN, SECOND_PIN),
        Path('.tools/h3-wallachia7-6719-third'),
        THIRD,
        'h3-wallachia7-training-third-v1',
    ),
    'fourth': Packet(
        (PLAN, SECOND_PIN, THIRD_PIN),
        Path('.tools/h3-wallachia7-6719-fourth'),
        FOURTH,
        'h3-wallachia7-training-fourth-v1',
    ),
    'fifth': Packet(
        (PLAN, SECOND_PIN, THIRD_PIN, FOURTH_PIN),
        Path('.tools/h3-wallachia7-6719-fifth'),
        FIFTH,
        'h3-wallachia7-training-fifth-v1',
    ),
    'sixth': Packet(
        (PLAN, SECOND_PIN, THIRD_PIN, FOURTH_PIN, FIFTH_PIN),
        Path('.tools/h3-wallachia7-6719-sixth'),
        SIXTH,
        'h3-wallachia7-training-sixth-v1',
    ),
    'seventh': Packet(
        (PLAN, SECOND_PIN, THIRD_PIN, FOURTH_PIN, FIFTH_PIN, SIXTH_PIN),
        Path('.tools/h3-wallachia7-training-seventh'),
        SEVENTH,
        'h3-wallachia7-training-seventh-v1',
        (BUILD, '6723'),
    ),
    'eighth': Packet(
        (PLAN, SECOND_PIN, THIRD_PIN, FOURTH_PIN, FIFTH_PIN, SIXTH_PIN, SEVENTH_PIN),
        Path('.tools/h3-wallachia7-training-eighth'),
        Path('docs/evidence/s3-04-h3-wallachia7-training-eighth.json'),
        'h3-wallachia7-training-eighth-v1',
    ),
}


def run(mode, root, packet=PACKETS['second']):
    prior = [read_pinned(*pin) for pin in packet.prior]
    previous = prior[-1]
    latest = read_pinned(*PINS['train'])
    state = recovery_state(Path('.tools'))
    require(all(report['sourcePinsSha256'] == state['sourcePinsSha256'] == latest['sourcePinsSha256']
                for report in prior),
            'Training corpus changed')
    planned = previous['nextWallachiaPlan']
    batches = [row for row in planned['batches'] if row['buildHypothesis'] in packet.builds]
    require(len(batches) == len(packet.builds) and {row['buildHypothesis'] for row in batches} == set(packet.builds),
            'Frozen Wallachia build plan changed')
    headers = [mid for batch in batches for mid in batch['headerIds']]
    require(len(headers) == len(set(headers)), 'Duplicate Wallachia replay request')
    league = planned['providerLeagueId']
    maps = index(state['sources']['history']['maps'])
    locators = {mid: archived_replay_url(maps[mid], int(league), archive_root=root) for mid in headers}
    origins = {mid: dict(url=url, sourceSha256=maps[mid]['receiptSha256']) for mid, url in locators.items()}
    prior_locators = previous['next6719ReplayLocators']
    headers_6719 = [mid for batch in batches if batch['buildHypothesis'] == BUILD for mid in batch['headerIds']]
    require({mid: origins[mid] for mid in headers_6719} == prior_locators, 'Frozen Wallachia replay locators changed')
    if mode == 'capture':
        capture(maps, locators, packet.cache)

    receipts, hashes = {}, {}
    load_receipts(packet.cache, headers, receipts, hashes)
    builds, clocks, profiles = training_observations(state, latest)
    for report in prior:
        add_observations(report, builds, clocks)
    needed = sorted({mid for batch in batches
                     for mid in required_clocks(batch, state['sources'], maps, locators, receipts, builds, clocks,
                                                verified_client_profiles=profiles)})
    if mode in ('capture', 'clocks'):
        return needed
    require({path.stem for path in packet.cache.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(packet.cache, ('stratz-' + mid for mid in needed), receipts, hashes)

    queue = dict(sourcePinsSha256=state['sourcePinsSha256'], events=[dict(planned, batches=batches)])
    baseline = {window: value['after'] for window, value in previous['windows'].items()}
    valve = read_pinned(*BRACKETS)[league]
    report, before, after = review_batches(
        queue, receipts, state['sources'], builds, clocks, origins, [valve], baseline,
        {**previous['inputs'], **{path.as_posix(): sha for path, sha in packet.prior}}, report_format=packet.format,
        check_score=True, versions={league: dict.fromkeys(packet.builds, 183)}, verified_client_profiles=profiles)
    for group in report['targetSeries']:
        require(group['valveMembership'] == state['membership'][group['seriesKey']]
                and group['valveMembership']['status'] == 'complete_map_list', 'Wallachia series changed')
    require(all(after[mid]['window'] == 'train' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside training')
    initial = training_whole_series(state, before)
    require(initial == previous['trainingWholeSeries']['after'], 'Training series baseline changed')

    ready = {mid for mid, row in after.items() if row['complete']}
    events = rank_events(dict(maps=state['targets']), read_pinned(*EVENTS), state['sources'], builds, clocks, ready,
                         state['membership'], windows=('train',), verified_client_profiles=profiles)
    next_event, = [event for event in events if event['providerLeagueId'] == league]
    next_locators = {mid: dict(url=archived_replay_url(maps[mid], int(league), archive_root=root),
                               sourceSha256=maps[mid]['receiptSha256'])
                     for row in next_event['batches'] if row['buildHypothesis'] == BUILD for mid in row['headerIds']}
    report.update(trainingWholeSeries=dict(before=initial, after=training_whole_series(state, after)),
                  receiptSha256=hashes, requestPlan=batches[0] if len(batches) == 1 else batches,
                  replayRequests=len(headers), stratzRequests=len(needed),
                  nextWallachiaPlan=next_event, next6719ReplayLocators=next_locators)
    if mode == 'write':
        save(packet.output, report)
    else:
        require(report == json.loads(packet.output.read_bytes()), 'Published Wallachia follow-up differs')
    return report['trainingWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--batch', choices=PACKETS, default='second')
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.archive_root, PACKETS[args.batch])))
