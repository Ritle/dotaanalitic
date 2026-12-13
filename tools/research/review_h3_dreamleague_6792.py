"""Verify the actual 6792 client and the matching historical maps for 1101572."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import digest, index
from plan_h3_bracket_requests import covered_map_count
from review_h3_birmingham_1078322 import add_observations
from review_h3_dreamleague_1101572 import REPORT as REPLAY_REPORT
from review_h3_dreamleague_6791 import read_archived_profile
from review_h3_dreamleague_6791_queue import load_context
from review_h3_dreamleague_validation_packet import plan_event
from review_h3_ewc_calibration_batch import load_receipts
from review_h3_ewc_clocks import clock_row, coverage, processed_before
from review_h3_first_batches import audit_rows, needed_clocks
from review_h3_late_pilot_builds import read_pinned, require, save


BUILD = '6792'
LEAGUE = 19696
CACHE = Path('.tools/h3-dreamleague-6792')
REPORT = Path('docs/evidence/s3-04-h3-dreamleague-6792-history.json')
REPLAYS = (REPLAY_REPORT, '09f6863562b293d6cc3bc4d1907f0b24606b518dffb4582e19acc043dedce08f')
TRACKER = '7cc9eba9fda14ec5da96873c088dd084f7e51ad4'
DOTABUFF = 'c879921869fe3d584399d74b0a8c20c61bbc2df7'
FILES = {
    'tracker-commits.json': 'fbb01b461e78eb6d46229e91751a1cfdf9deb4ce40038e7682261f2813903908',
    'dotabuff-commits.json': '7904bc564387b3023b1023c22fdc44a168240a46f342a7353379cc9467536a79',
    'steam.inf': '56269220bae8ed60195fc63b0b2eb41593e954fc6f2e4ae6a323ab1ac298e17e',
    'pak01_dir.txt': 'dd5784b094b6ce3955180a55a9bae3e9ff82d69024a7831fdcabc93f63400470',
    'npc_heroes.txt': 'b052c9681a7ee3d943d6d38f916076b1f5b9d1ed7716fb053f5377dd66d585dd',
}


def run(mode):
    replay = read_pinned(*REPLAYS)
    queue, catalogue, sources, profiles, builds, clocks, baseline, _ = load_context()
    require(replay['sourcePinsSha256'] == baseline['sourcePinsSha256'], 'H3 corpus changed')
    metadata, profile = read_archived_profile(
        sources, build=BUILD, cache=CACHE, hashes=FILES, tracker_revision=TRACKER, dotabuff_revision=DOTABUFF)
    metadata['matches6790'] = metadata['resource']['sha256'] == digest(sources['6790'])
    profiles[BUILD] = profile
    add_observations(replay, builds, clocks)
    maps = index(sources['history']['maps'])
    batch, = replay['requestPlan']['batches']
    target_plan, = batch['batch']
    archive_at = int(datetime.fromisoformat(metadata['steamTrackingCommitAt']).timestamp()) * 10**6
    require(all(builds[mid] == BUILD and archive_at < int(maps[mid]['startedAtUs']) for mid in target_plan['targets']),
            'Unexpected build or archive date for 1101572')
    _, before = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    needed = sorted(needed_clocks(dict(batch, buildHypothesis=BUILD), before, builds))
    require(not set(needed).intersection(clocks), 'Duplicate clock request')
    if mode == 'clocks':
        return needed

    require({p.stem for p in CACHE.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    receipts, hashes = {}, {}
    load_receipts(CACHE, ('stratz-' + mid for mid in needed), receipts, hashes)
    verified = {mid: clock_row(maps[mid], receipts['stratz-' + mid], True, league=LEAGUE, version=187)
                for mid in needed}
    clocks.update({mid: {key: receipt[key] for key in ('parsedDateTime', 'statsDateTime')}
                   for mid, receipt in verified.items()})
    audit, after = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
    groups = {key: set(row['withInputs']) | set(row['missingInputs'])
              for key, row in queue['series'].items() if row['window'] == 'validation'}

    def totals(rows):
        return covered_map_count(groups, queue['series'], {mid for mid, row in rows.items() if row['complete']})

    require(totals(before) == replay['validationWholeSeries']['after'], 'DreamLeague baseline differs')
    gained = sorted(mid for mid, row in after.items() if row['complete'] and not before[mid]['complete'])
    require(all(after[mid]['window'] == 'validation' for mid in gained), 'Unexpected gain outside validation')
    targets = [dict(matchId=mid, startedAtUs=maps[mid]['startedAtUs'], clientDelta=after[mid]['client'],
                    context=coverage([maps[historical] for historical in after[mid]['timely']], maps[mid]),
                    plannedHistoryId=donor, plannedHistoryBuild=builds[donor],
                    plannedHistoryProcessedBeforeStart=processed_before(verified[donor], int(maps[mid]['startedAtUs']))
                    if donor in verified else None, complete=after[mid]['complete'])
               for mid, donor in sorted(target_plan['historyToVerify'].items())]
    report = dict(format='h3-dreamleague-6792-history-v1', scope='exposed_development_only',
                  inputs={REPLAYS[0].as_posix(): REPLAYS[1]}, sourcePinsSha256=replay['sourcePinsSha256'],
                  client=metadata, sourceFiles=FILES, receiptSha256=hashes, historicalClocks=verified,
                  targets=targets, newlyCoveredMaps=gained,
                  validationWholeSeries=dict(before=totals(before), after=totals(after)),
                  strictEligibleMaps=audit['strictEligibleMaps'],
                  nextPlan=plan_event(after, queue, catalogue, sources, builds, clocks,
                                      verified_client_profiles=profiles),
                  replayRequests=0, stratzRequests=len(needed), trainingPerformed=False,
                  outcomesScored=False, deployable=False)
    if mode == 'write':
        save(REPORT, report)
    else:
        require(report == json.loads(REPORT.read_bytes()), 'Published DreamLeague 6792 review differs')
    return report['validationWholeSeries']


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('clocks', 'write', 'verify'))
    args = parser.parse_args()
    print(json.dumps(run(args.mode)))
