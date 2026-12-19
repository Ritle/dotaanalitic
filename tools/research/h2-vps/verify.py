"""Verify the checksum-pinned private H2 release without credentials or network calls."""
import base64
import configparser
import gzip
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
from hashlib import sha256

ROOT = Path(__file__).resolve().parents[3]
SERVICE = 'tools/research/h2-vps/'
ENTRY = SERVICE + 'monitor.mjs'
REPORT = 'docs/evidence/h2-january-readiness-20261220.json'


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(data):
    return sha256(data).hexdigest()


def inventory():
    # Refuse a source checkout before walking it. Never open an unlisted file.
    manifest = ROOT / 'SHA256SUMS'
    check(not manifest.is_symlink() and manifest.is_file(), 'missing_manifest')
    checksums = manifest.read_bytes()
    names = {line[66:] for line in checksums.decode('utf-8').splitlines()}
    directories = {parent.as_posix() for name in names for parent in Path(name).parents}
    paths = {}
    for path in ROOT.rglob('*'):
        check(not path.is_symlink(), 'unexpected_symlink')
        name = path.relative_to(ROOT).as_posix()
        if path.is_dir():
            check(name in directories, 'manifest_mismatch')
        elif path != manifest:
            check(name in names and path.is_file(), 'manifest_mismatch')
            paths[name] = path
    check(paths.keys() == names, 'manifest_mismatch')
    files = {name: path.read_bytes() for name, path in paths.items()}
    expected = ''.join(digest(files[k]) + '  ' + k + '\n' for k in sorted(files))
    check(checksums == expected.encode(), 'manifest_mismatch')
    return {**files, 'SHA256SUMS': checksums}


# Node 22's filesystem permissions do not prevent network calls. Fail on any socket,
# DNS lookup or fetch during the diagnostic entry point, including caught attempts.
GUARD = """
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
if (!process.permission || process.permission.has('fs.read',path.resolve('..')) ||
    process.permission.has('child') || process.permission.has('fs.write',process.cwd())) process.exit(90);
const offline=()=>process.exit(91);
globalThis.fetch=net.Socket.prototype.connect=dgram.createSocket=offline;
for(const api of [dns,dns.promises]) for (const key of Object.keys(api))
  if (/^(lookup|resolve|reverse)/.test(key)) api[key]=offline;
syncBuiltinESMExports();
"""


def verify(node):
    files = inventory()
    baseline = json.loads(files[REPORT])
    refs = baseline['references']
    cycle = refs['cycleSha256']
    check(digest(files['docs/evidence/h2-january-joint-window-owner-selection-20261211.json']) ==
          refs['selectionSha256'], 'unexpected_selection')
    summaries = files['replay/summary-' + refs['summarySha256'] + '.json']
    check(digest(summaries) == refs['summarySha256'], 'wrong_summary')
    review_hashes = json.loads(summaries)['reviewFileSha256']
    pages = json.loads(files['replay/organizers-' + cycle + '.json'])['pages']
    sys.path.insert(0, str(ROOT / 'tools/research'))
    from check_h2_organizer_pages import PAGES, parse_section
    for page in pages:
        key = page['key']
        body = files['organizers/' + key + '.source']
        review_bytes = files['organizers/' + key + '.review.json']
        check(digest(review_bytes) == review_hashes[key], 'wrong_organizer_review')
        review = json.loads(review_bytes)
        check(review['key'] == key and review['url'] == PAGES[key] == page['url'], 'wrong_organizer')
        check(digest(body) == review['sourceSha256'] == page['reviewedSha256'], 'wrong_organizer_body')
        check(parse_section(key, body)[0] == page['reviewedSectionSha256'], 'wrong_organizer_section')
    check({page['key'] for page in pages} == set(PAGES), 'missing_organizer')
    units = configparser.ConfigParser(interpolation=None)
    units.read_string(files[SERVICE + 'dota-h2-publications.timer'].decode())
    units.read_string(files[SERVICE + units['Timer']['Unit']].decode())
    service = units['Service']
    check(service['ExecStart'].split()[1:] == [ENTRY, 'poll'] and
          service['StateDirectory'] == 'dota-h2' and service['User'] == 'dota-schedule' and
          service['LoadCredentialEncrypted'].startswith('pandascore.token:'), 'unit_mismatch')
    guard = 'data:text/javascript;base64,' + base64.b64encode(GUARD.encode()).decode()
    env = {k: os.environ[k] for k in ('SystemRoot', 'WINDIR', 'PATH') if k in os.environ}
    run = subprocess.run([node, '--permission', '--allow-fs-read=' + str(ROOT), '--no-global-search-paths',
                          '--import', guard, ENTRY, 'replay', 'replay', cycle, cycle],
                         cwd=ROOT, env=env, capture_output=True, timeout=60, check=False)
    if run.returncode:
        # Keep operational input and raw responses out of diagnostics.
        if run.returncode not in (90, 91):
            print('Node replay failed. Check the runtime, file permissions and pinned inputs.', file=sys.stderr)
        raise ValueError('isolated_replay_failed_' + str(run.returncode))
    results = json.loads(run.stdout)
    check(len(results) == 2 and results[0] == results[1], 'repeat_changed')
    report = results[0]
    check(report['cycleSha256'] == cycle and report['checkedAt'] == baseline['checkedAt'] and
          report['status'] == 'unchanged' and not any(report[k] for k in
          ('registrationPerformed', 'targetOutcomesRequested', 'scoringPerformed', 'activationAllowed')),
          'unexpected_replay')
    expected = {entry['key']: entry for entry in baseline['entries']}
    check({r['key'] for r in report['editions']} == set(expected), 'edition_mismatch')
    for row in report['editions']:
        entry = expected[row['key']]
        check(row['health'] == 'ok' and row['provider'] == entry['providerStatus'] and not row['changes']
              and row['pairedMeetingIds'] == entry['scheduledPairs'] and row['stageIds'] == []
              and row['catalogue'] == entry.get('officialCatalogue')
              and row['editionRoute'] == entry.get('editionRouteStatus'), 'unexpected_edition_status')
    return dict(files=len(files), manifestSha256=digest(files['SHA256SUMS']), cycle=cycle,
                replay='unchanged', repeats=len(results), organizers=len(pages))


def pack(output, node):
    files = inventory()
    data = io.BytesIO()
    with gzip.GzipFile(fileobj=data, mode='wb', mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode='w', format=tarfile.GNU_FORMAT) as tar:
            for name, body in sorted(files.items()):
                member = tarfile.TarInfo(name)
                member.size, member.mode = len(body), 0o640
                tar.addfile(member, io.BytesIO(body))
    raw = data.getvalue()
    # Read back the generated archive in a second directory before publishing it.
    with tempfile.TemporaryDirectory(prefix='h2-unpacked-') as name:
        target = Path(name)
        with tarfile.open(fileobj=io.BytesIO(raw), mode='r:gz') as tar:
            for member in tar:
                check(member.isfile() and member.name in files, 'unexpected_member')
                dest = target / member.name
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open('xb') as f:
                    f.write(tar.extractfile(member).read())
        result = subprocess.run([sys.executable, '-I', '-B', SERVICE + 'verify.py', node],
                                cwd=target, stdout=subprocess.PIPE, timeout=80, check=True)
        proof = json.loads(result.stdout)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, 'O_BINARY', 0)
    with os.fdopen(os.open(output, flags, 0o600), 'wb') as f:
        f.write(raw)
    return dict(proof, sha256=digest(raw), size=len(raw))


if __name__ == '__main__':
    def offline(event, _):
        if event.startswith('socket.'):
            raise RuntimeError('unexpected_network_activity')

    sys.addaudithook(offline)
    check(sys.version_info >= (3, 11), 'python_3_11_required')
    if len(sys.argv) == 4 and sys.argv[1] == '--pack':
        print(json.dumps(pack(Path(sys.argv[2]), sys.argv[3])))
    else:
        check(len(sys.argv) <= 2, 'usage: verify.py [NODE]')
        print(json.dumps(verify(sys.argv[1] if len(sys.argv) == 2 else 'node')))
