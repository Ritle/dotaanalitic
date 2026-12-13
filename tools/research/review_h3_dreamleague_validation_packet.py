"""Verify all currently actionable DreamLeague 29 series in one validation packet."""
import argparse
from dataclasses import dataclass
import json
from pathlib import Path

from audit_h3_expansion import digest, index, load_sources, PINS
from plan_h3_bracket_requests import covered_map_count, scheduled_requests
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import add_observations
from review_h3_birmingham_build import archived_replay_url
from review_h3_dreamleague_6788_batch import BUILD_6788, EWC, LEAGUE
from review_h3_dreamleague_6788_next import BATCHES
from review_h3_dreamleague_6791 import LATEST
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import (
    PLAN, load_receipts, prior_evidence, required_clocks, review_development_batch,
)
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save


BASE = (BATCHES['alternate'].output, 'e0461af59ac38b0fda9c3ce3778368e4baa40e52f868656afd8dc3eb48913fe3')
PRIOR = (*BATCHES['alternate'].prior_reports, BASE)
CACHE = Path('.tools/h3-dreamleague-validation-packet')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-validation-packet.json')
FOLLOW_UP = Path('docs/evidence/s3-04-h3-dreamleague-validation-packet-follow-up.json')
SERIES_1097300 = Path('docs/evidence/s3-04-h3-dreamleague-validation-1097300.json')
SERIES_1097371 = Path('docs/evidence/s3-04-h3-dreamleague-validation-1097371.json')
VERSIONS = {'6788': 187, '6790': 187}


@dataclass(frozen=True)
class Packet:
    prior: tuple[tuple[Path, str], ...]
    cache: Path
    output: Path
    format: str


PACKETS = {
    'initial': Packet(PRIOR, CACHE, REPORT, 'h3-dreamleague-validation-packet-v1'),
    'follow-up': Packet(
        (*PRIOR, (REPORT, 'd026f28136fe57fe740e7d3adf20b24410a2ff0de92ae95092c6b92e49366610')),
        Path('.tools/h3-dreamleague-validation-packet-follow-up'),
        FOLLOW_UP,
        'h3-dreamleague-validation-packet-follow-up-v1',
    ),
}
PACKETS['1097300'] = Packet(
    (*PACKETS['follow-up'].prior, (FOLLOW_UP, 'e3e0eb9a6b4723572acb77fb4f00888b72dd30128b8fbdd9fcc80ebbc411b12a')),
    Path('.tools/h3-dreamleague-validation-1097300'),
    SERIES_1097300,
    'h3-dreamleague-validation-1097300-v1',
)
PACKETS['1097371'] = Packet(
    (*PACKETS['1097300'].prior, (SERIES_1097300, '2fe108a7ea3a7390b821570112b06c595dd78300508ea55c208c8b887038d130')),
    Path('.tools/h3-dreamleague-validation-1097371'),
    SERIES_1097371,
    'h3-dreamleague-validation-1097371-v1',
)
PACKETS['1097371-alternate'] = Packet(
    (*PACKETS['1097371'].prior, (SERIES_1097371, 'b4c7e308eb3359818fcc2759710cef82d34ccf46019c8df2716ede825383415a')),
    Path('.tools/h3-dreamleague-validation-1097371-alternate'),
    Path('docs/evidence/s3-04-h3-dreamleague-validation-1097371-alternate.json'),
    'h3-dreamleague-validation-1097371-alternate-v1',
)


def plan_event(rows, queue, catalogue, sources, builds, clocks, *, verified_client_profiles=None):
    targets = [row for row in rows.values() if row['window'] == 'validation' and row['series'] in queue['series']]
    ready = {row['id'] for row in targets if row['complete']}
    event, = [e for e in rank_events(dict(maps=targets), catalogue, sources, builds, clocks,
                                     ready, queue['series'], windows=('validation',), batch_size=len(targets),
                                     verified_client_profiles=verified_client_profiles)
              if e['providerLeagueId'] == LEAGUE]
    scheduled_requests([event], builds, clocks)
    return event


def validate_scope(event, previous):
    if 'nextPlan' in previous:
        require(event == previous['nextPlan'] and bool(event['batches'])
                and all(b['buildHypothesis'] in VERSIONS and not b['remainingSeries'] for b in event['batches']),
                'DreamLeague packet differs from the frozen follow-up queue')
        return
    prefixes = {batch['buildHypothesis']: batch['batch'] for batch in previous['nextBatches']}
    require(len(prefixes) == len(previous['nextBatches']) and set(prefixes) == set(VERSIONS)
            and {batch['buildHypothesis'] for batch in event['batches']} == set(prefixes),
            'DreamLeague packet build scope changed')
    for batch in event['batches']:
        prefix = prefixes[batch['buildHypothesis']]
        require(batch['batch'][:len(prefix)] == prefix and not batch['remainingSeries'],
                'DreamLeague packet differs from the frozen queue')


def run(mode, root, packet=PACKETS['initial']):
    prior = [read_pinned(*pin) for pin in packet.prior]
    previous = prior[-1]
    queue, catalogue = (read_pinned(*pin) for pin in (PLAN, EVENTS))
    require(queue['sourcePinsSha256'] == digest(PINS.read_bytes())
            and all(r['sourcePinsSha256'] == queue['sourcePinsSha256'] for r in prior),
            'H3 corpus changed')
    sources = load_sources()
    maps = index(sources['history']['maps'])
    builds, clocks, baseline = prior_evidence(sources, EWC, BUILD_6788, LATEST)
    for report in prior:
        add_observations(report, builds, clocks)
    baseline['validation'] = previous['windows']['validation']['after']
    _, rows = audit_rows(sources, builds, clocks)
    event = plan_event(rows, queue, catalogue, sources, builds, clocks)
    validate_scope(event, previous)
    queue['events'] = [event]
    locators = {mid: archived_replay_url(maps[mid], int(LEAGUE), archive_root=root)
                for batch in event['batches'] for mid in batch['headerIds']}
    if mode == 'capture':
        capture(maps, locators, packet.cache)

    receipts, hashes = {}, {}
    load_receipts(packet.cache, locators, receipts, hashes)
    needed = sorted({mid for batch in event['batches']
                     for mid in required_clocks(batch, sources, maps, locators, receipts, builds, clocks)})
    if mode in ('capture', 'clocks'):
        return needed
    require({p.stem for p in packet.cache.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(packet.cache, ('stratz-' + mid for mid in needed), receipts, hashes)

    report, before, after = review_development_batch(
        queue, sources, maps, locators, builds, clocks, baseline, receipts, versions=VERSIONS,
        inputs=(EWC, BUILD_6788, LATEST, EVENTS, *((path.as_posix(), sha) for path, sha in packet.prior)),
        report_format=packet.format)
    require(all(after[mid]['window'] == 'validation' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside validation')
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'validation'}

    def totals(rows):
        return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})

    before_validation = totals(before)
    require(before_validation == previous['validationWholeSeries']['after'], 'Validation baseline differs')
    report['validationWholeSeries'] = dict(before=before_validation, after=totals(after))
    report['windows'] = {'validation': report['windows']['validation']}
    report['partialSeries'] = [row for row in report['partialSeries'] if row['series'] in groups]
    report.update(receiptSha256=hashes, replayRequests=len(locators), stratzRequests=len(needed), requestPlan=event)
    report['nextPlan'] = plan_event(after, queue, catalogue, sources, builds, clocks)
    if mode == 'write':
        save(packet.output, report)
    else:
        require(report == json.loads(packet.output.read_bytes()), 'Published validation packet differs')
    return report['validationWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--batch', choices=PACKETS, default='initial')
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(run(args.mode, args.archive_root, PACKETS[args.batch])))
