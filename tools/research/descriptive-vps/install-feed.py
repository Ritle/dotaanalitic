"""One-time additive feed installation. Existing archive and patch worker are preserved."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
ROOT = Path('/opt/dota-descriptive-history')
SOURCE = ROOT / 'tools/research/descriptive-vps'
FILES = {'feed.mjs', 'feed-run.mjs', 'feed-schema.sql', 'registry-view.sql', 'feed-permissions.sql',
         'catalogue.json', 'dota-descriptive-feed.service', 'dota-descriptive-feed.timer', 'install-feed.py'}

def run(args, **kw):
    return subprocess.run(args, check=True, text=True, capture_output=True, **kw).stdout

def q(db, text):
    return run(['runuser', '-u', 'postgres', '--', 'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', text])

def install(args):
    assert os.geteuid() == 0
    data = Path(args.archive).read_bytes()
    assert hashlib.sha256(data).hexdigest() == args.sha256
    assert q('dota_descriptive_history', "SELECT purpose FROM descriptive_archive_control").strip() == 'descriptive-only'
    assert not q('dota_registry', "SELECT 1 FROM pg_namespace WHERE nspname='descriptive_feed'").strip()
    assert not q('dota_descriptive_history', "SELECT to_regclass('public.descriptive_feed_items')").strip()
    assert all(not (SOURCE / name).exists() for name in FILES)
    assert all(not (Path('/etc/systemd/system') / name).exists() for name in FILES if name.endswith(('.service', '.timer')))
    with tarfile.open(args.archive) as archive:
        members = archive.getmembers()
        assert {m.name for m in members} == FILES and len(members) == len(FILES)
        assert all(m.isfile() and m.size < 1048576 for m in members)
        archive.extractall(SOURCE, filter='data')
    for name in FILES:
        (SOURCE / name).chmod(0o644)
    q('dota_descriptive_history', 'BEGIN; SET ROLE dota_descriptive_owner;\n' +
      (SOURCE / 'feed-schema.sql').read_text() + '\nCOMMIT;')
    q('dota_registry', 'BEGIN;\n' + (SOURCE / 'registry-view.sql').read_text() +
      '\nGRANT CONNECT ON DATABASE dota_registry TO "dota-descriptive";'
      '\nGRANT USAGE ON SCHEMA descriptive_feed TO "dota-descriptive";'
      '\nGRANT SELECT ON ALL TABLES IN SCHEMA descriptive_feed TO "dota-descriptive";\nCOMMIT;')
    q('dota_descriptive_history', (SOURCE / 'feed-permissions.sql').read_text())
    finish(args)

def finish(args):
    for name in ['dota-descriptive-feed.service', 'dota-descriptive-feed.timer']:
        shutil.copyfile(SOURCE / name, Path('/etc/systemd/system') / name)
    run(['systemctl', 'daemon-reload'])
    # Verify module compatibility with the isolated installed code before enabling.
    run(['runuser', '-u', 'dota-descriptive', '--', '/opt/dota-dl30-runtime/bin/node',
         '--input-type=module', '-e', "await import('file:///opt/dota-descriptive-history/tools/research/descriptive-vps/feed.mjs')"])
    run(['systemd-analyze', 'verify', '/etc/systemd/system/dota-descriptive-feed.service', '/etc/systemd/system/dota-descriptive-feed.timer'])
    run(['systemctl', 'start', 'dota-descriptive-feed.service'])
    state = json.loads(Path('/var/lib/dota-descriptive-history/feed-status.json').read_text())
    assert state['status'] == 'ok' and state['providerRequests'] == 0
    run(['systemctl', 'enable', '--now', 'dota-descriptive-feed.timer'])
    report = {'format': 'descriptive-feed-install-v1', 'codeSha256': args.sha256, 'initialCycle': state,
              'timerEnabled': run(['systemctl', 'is-enabled', 'dota-descriptive-feed.timer']).strip() == 'enabled'}
    target = Path('/var/lib/dota-descriptive-bootstrap/feed-install-report.json')
    with target.open('x') as out:
        json.dump(report, out, indent=2)
    target.chmod(0o600)
    print(json.dumps(report))

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--archive', required=True)
    parser.add_argument('--sha256', required=True)
    install(parser.parse_args())
