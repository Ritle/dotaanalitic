"""Verify an approved collection report and recompute exposed training coverage."""

import argparse
import json
from pathlib import Path

from collect_h3_replay_batch import Collection, canonical, collect, digest, prepare
from prepare_h3_training_collection import collection_context
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_dreamleague28_6709 import BUILD as BUILD_6709, FILES as FILES_6709, load_profile
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save
from run_h3_replay_collection_queue import job_digest, read_job, valid_digest


REPORTS = {
    '1061873': ('blast6', '6697'),
    '1078602': ('birmingham', '6726'),
    '1078668': ('birmingham', '6726'),
    '951274': ('dreamleague25', '6327'),
    '1065857': ('dreamleague28', BUILD_6709),
    '1065959': ('dreamleague28', BUILD_6709),
    '1065903': ('dreamleague28', BUILD_6709),
}


def review(root, series_id):
    event, build = REPORTS[series_id]
    job = read_job(Path(f'docs/evidence/h3-replay-vps-jobs/{event}-{series_id}.json'))
    require(job['seriesId'] == series_id, 'Unexpected review series')
    completion = json.loads((root / 'completion.json').read_bytes())
    report_sha = completion['reportSha256']
    require(valid_digest(report_sha) and completion['jobSha256'] == job_digest(job), 'Different VPS job')
    report = read_pinned(root / 'report.json', report_sha)
    plan, maps, builds, clocks, profile = prepare(job['seriesId'], job['afterSeriesId'])
    require(digest(plan) == job['planSha256'] == completion['planSha256'] == report['planSha256'],
            'Different VPS plan')
    state, _, _, profiles, initial, before, totals, _ = collection_context(job['afterSeriesId'])
    client = None
    if build == BUILD_6709:
        client, archived = load_profile(state['sources'])
        require(archived == profile == profiles.get(build, profile), 'Archived profile differs from plan or prior context')
        profiles[build] = profile
    collection = Collection(root, offline=True)
    replayed = collect(plan, maps, builds, clocks, profile, collection)
    require(canonical(replayed) == (root / 'report.json').read_bytes() and not collection.requests
            and completion['ready'] == replayed['ready'], 'Offline report differs')
    headers, receipts, timing = {}, {}, {}
    cutoff = min(int(maps[mid]['startedAtUs']) for mid in plan['group']['targets'])
    for mid, evidence in replayed['evidence'].items():
        if 'build' in evidence:
            headers[mid] = {'serverBuild': evidence['build']}
        if 'stratzSha256' in evidence:
            receipt = read_pinned(root / f'stratz-{mid}.json', evidence['stratzSha256'])
            receipts[mid] = clock_row(maps[mid], receipt, True, league=int(plan['leagueId']),
                                      version=plan['providerGameVersionId'])
            timing[mid] = processed_before(receipts[mid], cutoff)
    final, after = audit_rows(state['sources'], builds, clocks, verified_client_profiles=profiles)
    gained = {window: sorted(mid for mid, row in after.items()
                             if row['window'] == window and row['complete'] and not before[mid]['complete'])
              for window in initial['windows']}
    require(initial['strictEligibleMaps'] == final['strictEligibleMaps'], 'Strict coverage changed')
    require(plan['build'] == build, 'Unexpected review build')
    result = dict(format=f'h3-{event}-{series_id}-collection-review-v1', scope='exposed_development_only', window='train',
                sourcePinsSha256=state['sourcePinsSha256'], job=job, completion=completion,
                headers=headers, historicalClocks=receipts, processedBeforeTarget=timing, collection=replayed,
                trainingWholeSeries=dict(before=totals, after=training_whole_series(state, after)),
                newlyCoveredMapsByWindow=gained, strictEligibleMaps=final['strictEligibleMaps'],
                trainingPerformed=False, deployable=False)
    if client is not None:
        result['archiveProfile'] = {**client, 'heroes': len(profile), 'sourceFiles': FILES_6709}
    return result


def main(default_series=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('receipts', type=Path)
    parser.add_argument('--series', choices=REPORTS, default=default_series, required=default_series is None)
    args = parser.parse_args()
    result = review(args.receipts, args.series)
    event, build = REPORTS[args.series]
    report_path = Path(f'docs/evidence/s3-04-h3-{event}-{build}-{args.series}.json')
    if args.mode == 'write':
        save(report_path, result)
    else:
        require(result == json.loads(report_path.read_bytes()), 'Published collection review differs')
    print(json.dumps({key: result[key] for key in ('completion', 'processedBeforeTarget', 'newlyCoveredMapsByWindow')}))


if __name__ == '__main__':
    main()
