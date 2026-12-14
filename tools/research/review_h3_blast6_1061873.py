"""Verify the BLAST collection report and recompute exposed training coverage."""

import argparse
import json
from pathlib import Path

from collect_h3_replay_batch import Collection, canonical, collect, digest, prepare
from plan_h3_training_follow_up import training_follow_up_context
from review_h3_birmingham_1078322 import training_whole_series
from review_h3_ewc_clocks import clock_row, processed_before
from review_h3_first_batches import audit_rows
from review_h3_late_pilot_builds import read_pinned, require, save
from run_h3_replay_collection_queue import job_digest, read_job, valid_digest


JOB = Path('docs/evidence/h3-replay-vps-jobs/blast6-1061873.json')
REPORT = Path('docs/evidence/s3-04-h3-blast6-6697-1061873.json')


def review(root):
    job = read_job(JOB)
    completion = json.loads((root / 'completion.json').read_bytes())
    report_sha = completion['reportSha256']
    require(valid_digest(report_sha) and completion['jobSha256'] == job_digest(job), 'Different VPS job')
    report = read_pinned(root / 'report.json', report_sha)
    plan, maps, builds, clocks, profile = prepare(job['seriesId'], job['afterSeriesId'])
    require(digest(plan) == job['planSha256'] == completion['planSha256'] == report['planSha256'],
            'Different VPS plan')
    state, _, _, profiles, initial, before, totals, *_ = training_follow_up_context()
    collection = Collection(root, offline=True)
    replayed = collect(plan, maps, builds, clocks, profile, collection)
    require(canonical(replayed) == (root / 'report.json').read_bytes() and not collection.requests
            and completion['ready'] == replayed['ready'], 'Offline report differs')
    headers, receipts, timing = {}, {}, {}
    target, = plan['group']['targets']
    cutoff = int(maps[target]['startedAtUs'])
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
    return dict(format='h3-blast6-1061873-collection-review-v1', scope='exposed_development_only', window='train',
                sourcePinsSha256=state['sourcePinsSha256'], job=job, completion=completion,
                headers=headers, historicalClocks=receipts, processedBeforeTarget=timing, collection=replayed,
                trainingWholeSeries=dict(before=totals, after=training_whole_series(state, after)),
                newlyCoveredMapsByWindow=gained, strictEligibleMaps=final['strictEligibleMaps'],
                trainingPerformed=False, deployable=False)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('write', 'verify'))
    parser.add_argument('receipts', type=Path)
    args = parser.parse_args()
    result = review(args.receipts)
    if args.mode == 'write':
        save(REPORT, result)
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published BLAST review differs')
    print(json.dumps({key: result[key] for key in ('completion', 'processedBeforeTarget', 'newlyCoveredMapsByWindow')}))
