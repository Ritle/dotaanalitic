"""Run named, pinned H3 coverage campaigns from the local or signed registry inbox."""

import argparse
from functools import partial
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory

from h3_training_campaign_submissions import registry_submissions, verify_submission
from run_h3_replay_collection_queue import worktree_for
from run_h3_replay_queue import BATCH, MAX_ATTEMPTS, digest_file, read_registry, require, valid_digest


TERMINAL = {'exhausted', 'budgetReached'}
FORMAT = 'h3-training-campaign-progress-v1'


def decode_campaign_job(raw, expected_name=None):
    require(len(raw) <= 4096, 'Oversized campaign description')
    job = json.loads(raw)
    require(isinstance(job, dict) and job.keys() == {'format', 'campaign', 'archiveSha256', 'manifestSha256', 'policySha256'}
            and job['format'] == 'h3-training-campaign-job-v1'
            and isinstance(job['campaign'], str) and len(job['campaign']) <= 63 and BATCH.fullmatch(job['campaign'])
            and (expected_name is None or job['campaign'] == expected_name),
            'Invalid campaign description')
    require(valid_digest(job['archiveSha256']) and valid_digest(job['policySha256'])
            and (job['manifestSha256'] is None or valid_digest(job['manifestSha256'])), 'Invalid campaign digest')
    return job


def read_campaign_job(path):
    require(path.stat().st_size <= 4096, 'Oversized campaign description')
    return decode_campaign_job(path.read_bytes(), path.stem)


def save(path, data):
    with TemporaryDirectory(prefix='.campaign-', dir=path.parent) as temp:
        staged = Path(temp) / 'data.json'
        staged.write_text(json.dumps(data) + '\n', encoding='utf8')
        staged.replace(path)


def run_worker(job, worktree, progress_dir, credential):
    policy_path = worktree / 'docs' / 'evidence' / 'h3-training-campaigns' / f"{job['campaign']}.json"
    require(digest_file(policy_path) == job['policySha256'], 'Campaign policy digest differs')
    command = [sys.executable, '-I', '-B', '-c',
               "import runpy,sys; sys.path.insert(0,'tools/research'); "
               "runpy.run_module('run_h3_training_campaign',run_name='__main__')",
               'run', '--campaign', job['campaign'], '--state', str(progress_dir)]
    if credential and credential.stat().st_size:
        command.extend(['--credential', str(credential)])
    result = subprocess.run(command, cwd=worktree, timeout=600, capture_output=True, check=False)
    if result.returncode:
        reason = result.stderr.decode('utf-8', errors='replace').strip().splitlines()
        raise ValueError(f'Campaign worker exit {result.returncode}: {reason[-1][:300] if reason else "no diagnostic"}')
    report = json.loads(result.stdout)
    require(report['format'] == FORMAT and report['campaign'] == job['campaign']
            and report['policySha256'] == job['policySha256'] and report['scope'] == 'exposed_development_only',
            'Unexpected campaign result')
    return report


def publish_report(report):
    raw = json.dumps(report, separators=(',', ':'), sort_keys=True).encode()
    require(0 < len(raw) <= 512 * 1024, 'Campaign report exceeds the publication limit')
    # Only ASCII hex is interpolated, and the registry function validates the decoded document.
    sql = f"BEGIN READ WRITE; SELECT public.publish_h3_campaign_report(decode('{raw.hex()}', 'hex')); COMMIT;\n"
    result = subprocess.run(['psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-h', '/run/postgresql',
                             '-U', 'dota-h3-collection', '-d', 'dota_registry'],
                            input=sql.encode(), capture_output=True, timeout=30, check=False)
    expected = sha256(raw).hexdigest()
    require(result.returncode == 0 and result.stdout.decode().strip() == expected, 'Campaign registry publication failed')
    return expected


def campaign_jobs(queue, state, allowed_signers, submissions):
    local_names = set()
    for path in sorted(queue.glob('*.json')):
        with path.open('rb') as source:
            raw = source.read(4097)
        job = decode_campaign_job(raw, path.stem)
        local_names.add(job['campaign'])
        yield job, sha256(raw).hexdigest()

    if allowed_signers is None or not allowed_signers.is_file():
        return
    bindings = state / 'registry-jobs'
    bindings.mkdir(exist_ok=True)
    for envelope in submissions():
        try:
            raw = verify_submission(envelope, allowed_signers)
            job = decode_campaign_job(raw)
        except ValueError:
            continue
        campaign = job['campaign']
        if campaign in local_names:
            continue
        key = sha256(raw).hexdigest()
        binding = bindings / f'{campaign}.json'
        if binding.exists():
            if json.loads(binding.read_bytes())['sha256'] != key:
                continue
        else:
            save(binding, {'sha256': key})
        yield job, key


def run_queue(queue, state, credential, fetch=None, worker=run_worker, publish=publish_report, *,
              allowed_signers=None, submissions=registry_submissions):
    fetch = fetch or partial(read_registry, role='dota-h3-collection')
    for subdir in ('snapshots', 'campaigns', 'failures'):
        (state / subdir).mkdir(exist_ok=True)
    for job, key in campaign_jobs(queue, state, allowed_signers, submissions):
        dest = state / 'campaigns' / key
        dest.mkdir(exist_ok=True)
        failure = state / 'failures' / f'{key}.json'
        attempts = json.loads(failure.read_bytes())['attempts'] if failure.exists() else 0
        if attempts >= MAX_ATTEMPTS:
            continue
        try:
            completed = dest / 'published-terminal.json'
            latest = dest / 'latest.json'
            if completed.exists():
                require(json.loads(completed.read_bytes())['reportFileSha256'] == digest_file(latest),
                        'Terminal campaign report changed')
                continue
            worktree = worktree_for(job, state, fetch)
            # Retry a registry outage before advancing a completed collector step.
            outbox = dest / 'unpublished.json'
            if not outbox.exists():
                report = worker(job, worktree, dest, credential)
                save(outbox, report)
            else:
                report = json.loads(outbox.read_bytes())
            checksum = publish(report)
            outbox.replace(latest)
            if report['status'] in TERMINAL:
                save(completed, {'sha256': checksum, 'reportFileSha256': digest_file(latest)})
            failure.unlink(missing_ok=True)
            print(json.dumps({'campaign': job['campaign'], 'status': report['status'], 'sha256': checksum,
                              'rounds': len(report['rounds']), **report['trainingWholeSeries']}), flush=True)
            return 0
        except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
            save(failure, {'attempts': attempts + 1, 'error': str(error)})
            print(f'campaign {job["campaign"]} attempt {attempts + 1}/{MAX_ATTEMPTS}: {error}', file=sys.stderr)
            return 1
    return 0


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--queue', type=Path, required=True)
    parser.add_argument('--state', type=Path, required=True)
    parser.add_argument('--credential', type=Path)
    parser.add_argument('--allowed-signers', type=Path)
    args = parser.parse_args()
    sys.exit(run_queue(args.queue, args.state, args.credential, allowed_signers=args.allowed_signers))
