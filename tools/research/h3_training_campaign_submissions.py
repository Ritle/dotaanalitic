"""Sign and read H3 campaign submissions in the private research registry."""

import argparse
from base64 import b64decode, b64encode
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from run_h3_replay_queue import require, valid_digest


FORMAT = 'h3-training-campaign-submission-v1'
NAMESPACE = 'h3-training-campaign@dotaanalitic'
SIGNER = 'pc2'
PREFIX = b'{"format":"h3-training-campaign-submission-v1","job":'
MAX_ENVELOPE = 8192
PAGE_SIZE = 32


def ssh_keygen():
    if os.name == 'nt':
        return str(Path(os.environ['SystemRoot']) / 'System32/OpenSSH/ssh-keygen.exe')
    return '/usr/bin/ssh-keygen'


def sign_job(job, key):
    result = subprocess.run([ssh_keygen(), '-Y', 'sign', '-f', str(key), '-n', NAMESPACE],
                            input=job, stdout=subprocess.PIPE, check=True)
    envelope = json.dumps({
        'format': FORMAT,
        'job': b64encode(job).decode('ascii'),
        'signature': b64encode(result.stdout).decode('ascii'),
    }, separators=(',', ':')).encode('ascii')
    require(len(envelope) <= MAX_ENVELOPE, 'Oversized campaign submission')
    return envelope


def verify_submission(envelope, allowed_signers):
    require(len(envelope) <= MAX_ENVELOPE and envelope.startswith(PREFIX), 'Invalid campaign submission')
    document = json.loads(envelope)
    require(isinstance(document, dict) and document.keys() == {'format', 'job', 'signature'}
            and document['format'] == FORMAT and isinstance(document['job'], str)
            and isinstance(document['signature'], str), 'Invalid campaign submission')
    job = b64decode(document['job'], validate=True)
    signature = b64decode(document['signature'], validate=True)
    require(0 < len(job) <= 4096 and 0 < len(signature) <= 2048, 'Invalid campaign signature size')
    with TemporaryDirectory(prefix='h3-signature-') as directory:
        path = Path(directory) / 'job.sig'
        path.write_bytes(signature)
        result = subprocess.run([ssh_keygen(), '-Y', 'verify', '-f', str(allowed_signers), '-I', SIGNER,
                                 '-n', NAMESPACE, '-s', str(path)],
                                input=job, capture_output=True, timeout=5, check=False)
    require(result.returncode == 0, 'Untrusted campaign signature')
    return job


def registry_submissions():
    cursor = ''
    while True:
        require(not cursor or valid_digest(cursor), 'Invalid submission cursor')
        # Only the previous SHA-256 and fixed ASCII hex prefix are interpolated.
        sql = (
            "SELECT sha256, encode(body, 'hex') FROM public.research_artifacts "
            f"WHERE sha256 > '{cursor}' AND octet_length(body) <= {MAX_ENVELOPE} "
            f"AND substring(body FROM 1 FOR {len(PREFIX)}) = decode('{PREFIX.hex()}', 'hex') "
            f'ORDER BY sha256 LIMIT {PAGE_SIZE}'
        )
        result = subprocess.run(
            ['/usr/bin/psql', '-XAtqw', '-F', '|', '-h', '/run/postgresql', '-U', 'dota-h3-collection',
             '-d', 'dota_registry', '-v', 'ON_ERROR_STOP=1', '-c', sql],
            env={'PGCONNECT_TIMEOUT': '8', 'PGOPTIONS': '-c statement_timeout=30000'},
            capture_output=True, timeout=40, check=False,
        )
        require(result.returncode == 0, 'Campaign submission registry query failed')
        rows = result.stdout.decode('ascii').splitlines()
        for row in rows:
            cursor, hex_payload = row.split('|')
            payload = bytes.fromhex(hex_payload)
            require(sha256(payload).hexdigest() == cursor, 'Campaign submission digest mismatch')
            yield payload
        if len(rows) < PAGE_SIZE:
            return


if __name__ == '__main__':
    from run_h3_training_campaign_queue import decode_campaign_job

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--key', required=True, type=Path)
    parser.add_argument('job', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    job = args.job.read_bytes()
    decode_campaign_job(job, args.job.stem)
    payload = sign_job(job, args.key)
    with args.output.open('xb') as target:
        target.write(payload)
    print(sha256(payload).hexdigest())
