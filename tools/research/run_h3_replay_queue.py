"""Reproduce approved H3 reports from pinned private-registry archives."""

import argparse
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory


JOB_FORMAT = 'h3-replay-queue-v1'
DIGEST = re.compile(r'[0-9a-f]{64}')
BATCH = re.compile(r'[a-z0-9][a-z0-9-]{0,79}')
MAX_ARTIFACT = 16 * 1024**2
MAX_ARCHIVE = 512 * 1024**2
MAX_UNPACKED = 2 * 1024**3
MAX_ATTEMPTS = 3


def require(condition, message):
    if not condition:
        raise ValueError(message)


def valid_digest(value):
    return isinstance(value, str) and DIGEST.fullmatch(value) is not None


def digest_file(path):
    with path.open('rb') as source:
        return file_digest(source, 'sha256').hexdigest()


def read_job(path):
    require(path.stat().st_size <= 4096, 'Oversized job description')
    job = json.loads(path.read_bytes())
    require(isinstance(job, dict) and job.keys() == {
        'format', 'batch', 'archiveSha256', 'manifestSha256', 'reportSha256',
    } and job['format'] == JOB_FORMAT, 'Invalid job description')
    require(BATCH.fullmatch(path.stem) and path.stem == job['batch'], 'Job name differs from batch')
    require(valid_digest(job['archiveSha256']) and valid_digest(job['reportSha256'])
            and (job['manifestSha256'] is None or valid_digest(job['manifestSha256'])), 'Invalid job digest')
    return job


def read_registry(digest, *, role='dota-h3-replay'):
    require(valid_digest(digest), 'Invalid registry digest')
    require(role in {'dota-h3-replay', 'dota-h3-collection'}, 'Invalid registry reader role')
    result = subprocess.run(
        ['/usr/bin/psql', '-XAtq', '-w', '-h', '/run/postgresql', '-U', role,
         '-d', 'dota_registry', '-v', 'ON_ERROR_STOP=1', '-c',
         f"SELECT encode(body, 'hex') FROM public.research_artifacts WHERE sha256 = '{digest}' "
         f'AND octet_length(body) BETWEEN 1 AND {MAX_ARTIFACT}'],
        env={'PGCONNECT_TIMEOUT': '8', 'PGOPTIONS': '-c statement_timeout=30000'},
        capture_output=True, timeout=40, check=False,
    )
    require(result.returncode == 0, 'Registry query failed')
    require(result.stdout, f'Registry artifact missing: {digest}')
    return bytes.fromhex(result.stdout.decode('ascii'))


def read_verified(fetch, digest):
    payload = fetch(digest)
    require(0 < len(payload) <= MAX_ARTIFACT and sha256(payload).hexdigest() == digest,
            f'Registry artifact digest mismatch: {digest}')
    return payload


def download(job, target, fetch):
    expected = job['archiveSha256']
    manifest_digest = job['manifestSha256']
    if manifest_digest is None:
        target.write_bytes(read_verified(fetch, expected))
        return
    manifest = json.loads(read_verified(fetch, manifest_digest))
    require(isinstance(manifest, dict) and manifest.get('format') == 'shared-research-multipart-v1'
            and manifest.get('sha256') == expected, 'Multipart manifest differs from job')
    size, parts = manifest.get('bytes'), manifest.get('parts')
    require(type(size) is int and MAX_ARTIFACT < size <= MAX_ARCHIVE and isinstance(parts, list)
            and 0 < len(parts) <= 64, 'Invalid multipart archive size')
    require(all(isinstance(part, dict) and valid_digest(part.get('sha256'))
                and type(part.get('bytes')) is int and 0 < part['bytes'] <= 8 * 1024**2 for part in parts)
            and sum(part['bytes'] for part in parts) == size, 'Invalid multipart archive parts')
    with target.open('xb') as output:
        for part in parts:
            data = read_verified(fetch, part['sha256'])
            require(len(data) == part['bytes'], 'Registry part size mismatch')
            output.write(data)
    require(digest_file(target) == expected, 'Assembled archive digest mismatch')


def unpack(source, destination):
    seen = set()
    size = 0
    with tarfile.open(source, 'r:gz') as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            require(path.parts and not path.is_absolute() and '..' not in path.parts
                    and '\\' not in member.name and ':' not in member.name
                    and path.parts[0] in {'.tools', 'docs', 'tools', 'SHA256SUMS'}
                    and path not in seen and (member.isdir() or member.isfile()),
                    'Unsupported or duplicate archive path')
            seen.add(path)
            size += member.size
            require(0 <= member.size and size <= MAX_UNPACKED and len(seen) <= 10000,
                    'Unpacked archive exceeds limits')
            output = destination.joinpath(*path.parts)
            if member.isdir():
                output.mkdir(parents=True, exist_ok=True)
            else:
                output.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as data, output.open('xb') as target:
                    shutil.copyfileobj(data, target)


def reproduce(worktree, batch):
    report = worktree / 'docs' / 'evidence' / f's3-04-h3-{batch}.json'
    report.unlink(missing_ok=True)
    result = subprocess.run(
        [sys.executable, '-I', '-B', '-c',
         "import runpy, sys; sys.path.insert(0, 'tools/research'); "
         "runpy.run_path('tools/research/review_h3_birmingham_6725_follow_up.py', run_name='__main__')",
         'write', '--batch', batch, '--archive-root', '.tools/pc1-h3-provider-archive'],
        cwd=worktree, timeout=240, stdout=subprocess.DEVNULL, check=False,
    )
    require(result.returncode == 0, 'Replay verifier failed')
    return report


def process_job(job, state, fetch, verify):
    batch = job['batch']
    report = state / f's3-04-h3-{batch}.json'
    if report.exists():
        require(digest_file(report) == job['reportSha256'], 'Existing report digest differs')
        return False
    with TemporaryDirectory(prefix='.replay-', dir=state) as directory:
        scratch = Path(directory)
        archive = scratch / 'source.tar.gz'
        worktree = scratch / 'snapshot'
        download(job, archive, fetch)
        unpack(archive, worktree)
        result = verify(worktree, batch)
        require(digest_file(result) == job['reportSha256'], 'Reproduced report digest differs')
        os.link(result, report)
    return True


def run_queue(queue, state, fetch=read_registry, verify=reproduce):
    failures = state / 'failures'
    failures.mkdir(exist_ok=True)
    had_error = False
    for path in sorted(queue.glob('*.json')):
        failure = failures / path.name
        attempts = 0
        try:
            if failure.exists():
                attempts = json.loads(failure.read_bytes())['attempts']
            if attempts >= MAX_ATTEMPTS:
                continue
            job = read_job(path)
            if process_job(job, state, fetch, verify):
                print(f"completed {job['batch']} {job['reportSha256']}", flush=True)
                failure.unlink(missing_ok=True)
                break
            failure.unlink(missing_ok=True)
        except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
            details = {'attempts': attempts + 1, 'error': str(error)}
            with TemporaryDirectory(prefix='.failure-', dir=failures) as directory:
                staged = Path(directory) / 'failure.json'
                staged.write_text(json.dumps(details) + '\n', encoding='utf-8')
                staged.replace(failure)
            print(f'failed {path.stem} attempt {attempts + 1}/{MAX_ATTEMPTS}: {error}', file=sys.stderr, flush=True)
            had_error = True
            break
    return int(had_error)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--queue', type=Path, required=True)
    parser.add_argument('--state', type=Path, required=True)
    args = parser.parse_args()
    if not args.queue.is_dir() or not args.state.is_dir():
        parser.error('Queue and state directories must exist')
    sys.exit(run_queue(args.queue, args.state))
