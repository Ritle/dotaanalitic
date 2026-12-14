"""Run approved collection plans in the dedicated online VPS service."""

import argparse
from functools import partial
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import time

from run_h3_replay_queue import BATCH, MAX_ATTEMPTS, digest_file, download, read_registry, require, unpack, valid_digest


JOB_FORMAT = 'h3-replay-collection-job-v1'
REPORT_FORMAT = 'h3-dreamleague25-collection-report-v1'
REPORT_FORMATS = (REPORT_FORMAT, 'h3-training-collection-report-v1')
SERIES_ID = re.compile(r'[1-9][0-9]{0,18}')
NODE = '/opt/dota-h3-runtime/bin/node'
COLLECTOR = 'tools/research/collect_h3_replay_batch.py'


def read_job(path):
    require(path.stat().st_size <= 4096, 'Oversized collection job')
    job = json.loads(path.read_bytes())
    require(isinstance(job, dict) and job.keys() == {
        'format', 'batch', 'archiveSha256', 'manifestSha256', 'seriesId', 'afterSeriesId', 'planSha256',
    } and job['format'] == JOB_FORMAT, 'Invalid collection job')
    require(BATCH.fullmatch(path.stem) and path.stem == job['batch'], 'Job name differs from batch')
    require(all(isinstance(job[key], str) and SERIES_ID.fullmatch(job[key])
                for key in ('seriesId', 'afterSeriesId')), 'Invalid series identifier')
    require(all(valid_digest(job[key]) for key in ('archiveSha256', 'planSha256'))
            and (job['manifestSha256'] is None or valid_digest(job['manifestSha256'])), 'Invalid archive or plan digest')
    return job


def job_digest(job):
    return sha256(json.dumps(job, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def worktree_for(job, state, fetch):
    destination = state / 'snapshots' / job['archiveSha256']
    if not destination.exists():
        with TemporaryDirectory(prefix='.snapshot-', dir=destination.parent) as directory:
            stage = Path(directory)
            archive = stage / 'source.tar.gz'
            worktree = stage / 'worktree'
            download(job, archive, fetch)
            unpack(archive, worktree)
            require((worktree / COLLECTOR).is_file(), 'Approved collector is missing')
            worktree.rename(destination)
    return destination


def cache_for(job, state, worktree):
    cache = state / 'caches' / job_digest(job)
    if not cache.exists():
        with TemporaryDirectory(prefix='.cache-', dir=cache.parent) as directory:
            stage = Path(directory) / 'cache'
            seed = worktree / '.tools' / f"h3-dreamleague25-{job['seriesId']}"
            if seed.is_dir():
                shutil.copytree(seed, stage)
            else:
                stage.mkdir()
            stage.rename(cache)
    return cache


def cooldown_active(cache):
    return any(float(path.read_text(encoding='ascii')) > time.time() for path in cache.glob('.*-retry-after'))


def run_collector(job, worktree, cache, credential):
    command = [sys.executable, '-I', '-B', '-c',
               "import runpy, sys; sys.path.insert(0, 'tools/research'); "
               f"runpy.run_path('{COLLECTOR}', run_name='__main__')",
               'collect', '--series', job['seriesId'], '--after', job['afterSeriesId'],
               '--plan-sha256', job['planSha256'], '--cache-directory', str(cache), '--node', NODE]
    if credential is not None and credential.stat().st_size:
        command.extend(['--env-file', str(credential)])
    result = subprocess.run(command, cwd=worktree, timeout=520, capture_output=True, check=False)
    if result.returncode:
        if cooldown_active(cache):
            return None
        reason = result.stderr.decode('utf-8', errors='replace').strip().splitlines()
        raise ValueError(f'Collector exit {result.returncode}: {reason[-1][:300] if reason else "no diagnostic"}')
    summary = json.loads(result.stdout)
    report = cache / f"collection-{job['planSha256']}.json"
    require(Path(summary['report']) == report and type(summary['ready']) is bool
            and isinstance(summary['providerAttempts'], dict), 'Unexpected collector summary')
    return summary['providerAttempts']


def publish(job, state, cache, attempts):
    destination = state / 'reports' / job['batch']
    produced = cache / f"collection-{job['planSha256']}.json"
    report = json.loads(produced.read_bytes())
    require(report.get('format') in REPORT_FORMATS and report.get('planSha256') == job['planSha256']
            and type(report.get('ready')) is bool, 'Unapproved collection report')
    with TemporaryDirectory(prefix='.report-', dir=destination.parent) as directory:
        stage = Path(directory) / 'result'
        stage.mkdir()
        report_path = stage / 'report.json'
        shutil.copyfile(produced, report_path)
        completion = dict(jobSha256=job_digest(job), planSha256=job['planSha256'], ready=report['ready'],
                          reportSha256=digest_file(report_path), providerAttempts=attempts)
        (stage / 'completion.json').write_text(json.dumps(completion) + '\n', encoding='utf-8')
        stage.rename(destination)
    return completion


def run_queue(queue, state, credential, fetch=None, collect=run_collector):
    if fetch is None:
        fetch = partial(read_registry, role='dota-h3-collection')
    for name in ('snapshots', 'caches', 'reports', 'failures'):
        (state / name).mkdir(exist_ok=True)
    for path in sorted(queue.glob('*.json')):
        failure = state / 'failures' / path.name
        attempts = 0
        try:
            if failure.exists():
                attempts = json.loads(failure.read_bytes())['attempts']
            if attempts >= MAX_ATTEMPTS:
                continue
            job = read_job(path)
            destination = state / 'reports' / job['batch']
            if destination.exists():
                stamp = json.loads((destination / 'completion.json').read_bytes())
                require(stamp['jobSha256'] == job_digest(job)
                        and stamp['reportSha256'] == digest_file(destination / 'report.json'), 'Published job differs')
                failure.unlink(missing_ok=True)
                continue
            worktree = worktree_for(job, state, fetch)
            cache = cache_for(job, state, worktree)
            if cooldown_active(cache):
                continue
            provider_attempts = collect(job, worktree, cache, credential)
            if provider_attempts is None:
                continue
            completion = publish(job, state, cache, provider_attempts)
            failure.unlink(missing_ok=True)
            print(json.dumps({'batch': job['batch'], **completion}), flush=True)
            return 0
        except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
            with TemporaryDirectory(prefix='.failure-', dir=failure.parent) as directory:
                staged = Path(directory) / 'failure.json'
                staged.write_text(json.dumps({'attempts': attempts + 1, 'error': str(error)}) + '\n',
                                  encoding='utf-8')
                staged.replace(failure)
            print(f'failed {path.stem} attempt {attempts + 1}/{MAX_ATTEMPTS}: {error}', file=sys.stderr, flush=True)
            return 1
    return 0


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--queue', type=Path, required=True)
    parser.add_argument('--state', type=Path, required=True)
    parser.add_argument('--credential', type=Path)
    args = parser.parse_args()
    sys.exit(run_queue(args.queue, args.state, args.credential))
