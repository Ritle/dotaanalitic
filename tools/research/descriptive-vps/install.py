"""One-time root bootstrap of the dedicated descriptive database. Refuses existing targets."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import tarfile

ROOT = Path('/opt/dota-descriptive-history')
DATA = Path('/var/lib/dota-descriptive-bootstrap')
DB = 'dota_descriptive_history'
NODE = '/opt/dota-dl30-runtime/bin/node'

def run(args, **kw):
    return subprocess.run(args, check=True, text=True, capture_output=True, **kw).stdout

def psql(command, database='postgres'):
    return run(['runuser', '-u', 'postgres', '--', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-At', '-d', database, '-c', command])

def install(args):
    assert os.geteuid() == 0
    code, snapshot = Path(args.code), Path(args.snapshot)
    assert hashlib.sha256(code.read_bytes()).hexdigest() == args.code_sha
    assert hashlib.sha256(snapshot.read_bytes()).hexdigest() == args.snapshot_sha
    assert not ROOT.exists() and not DATA.exists(), 'existing_installation'
    assert not psql("SELECT 1 FROM pg_database WHERE datname='dota_descriptive_history'").strip()
    assert not psql("SELECT 1 FROM pg_roles WHERE rolname IN ('dota_descriptive_owner','dota-descriptive')").strip()
    ROOT.mkdir(mode=0o755)
    with tarfile.open(code) as archive:
        for member in archive.getmembers():
            target = (ROOT / member.name).resolve()
            assert target.is_relative_to(ROOT) and (member.isfile() or member.isdir()), 'unsafe_archive'
            assert member.name.rstrip('/') == 'tools/research/descriptive-vps' or member.name.startswith(('tools/research/descriptive-vps/', 'apps/worker/')), 'unexpected_archive_path'
        archive.extractall(ROOT, filter='data')
    for path in ROOT.rglob('*'):
        path.chmod(0o755 if path.is_dir() else 0o644)
    (ROOT / 'packages').symlink_to('/opt/dota-dl30/packages', target_is_directory=True)
    (ROOT / 'apps/worker/node_modules').symlink_to('/opt/dota-dl30/apps/worker/node_modules', target_is_directory=True)
    run(['useradd', '--system', '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', 'dota-descriptive'])
    psql('CREATE ROLE dota_descriptive_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE')
    psql('CREATE ROLE "dota-descriptive" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION')
    psql('CREATE DATABASE dota_descriptive_history OWNER dota_descriptive_owner TEMPLATE template0')
    source = ROOT / 'tools/research/descriptive-vps'
    psql('BEGIN; SET ROLE dota_descriptive_owner;\n' + (source / 'schema.sql').read_text() + '\nCOMMIT;', DB)
    DATA.mkdir(mode=0o750)
    account = pwd.getpwnam('postgres')
    os.chown(DATA, 0, account.pw_gid)
    frozen = DATA / 'initial-snapshot.json'
    shutil.copyfile(snapshot, frozen)
    os.chown(frozen, 0, account.pw_gid)
    frozen.chmod(0o640)
    env = dict(os.environ, DESCRIPTIVE_TARGET_URL='postgresql:///dota_descriptive_history?host=/var/run/postgresql&user=postgres')
    command = ['runuser', '-u', 'postgres', '--', NODE, str(source / 'import.mjs'), str(frozen), args.snapshot_sha]
    first = json.loads(run(command, env=env))
    second = json.loads(run(command, env=env))
    assert first['status'] == 'imported' and second['status'] == 'unchanged' and first['sha256'] == second['sha256']
    finish(args, first, second)

def finish(args, first, second):
    source = ROOT / 'tools/research/descriptive-vps'
    psql((source / 'permissions.sql').read_text(), DB)
    checks = []
    for role in ['dota_registry_pc1', 'dota_registry_pc2']:
        result = psql('SET ROLE ' + role + "; SELECT count(*)=52 AND bool_and(is_pro) FROM matches; "
            "SELECT NOT has_schema_privilege('public','CREATE') AND NOT has_database_privilege(current_database(),'TEMP') "
            "AND NOT EXISTS(SELECT 1 FROM pg_tables WHERE schemaname='public' AND has_table_privilege(quote_ident(schemaname)||'.'||quote_ident(tablename),'INSERT,UPDATE,DELETE,TRUNCATE'));", DB)
        assert result.strip().splitlines()[-2:] == ['t', 't'], 'reader_privileges'
        checks.append(role)
    backup = DATA / 'initial-backup.dump'
    assert not backup.exists(), 'existing_backup'
    with backup.open('wb') as output:
        subprocess.run(['runuser', '-u', 'postgres', '--', 'pg_dump', '-Fc', DB], stdout=output, stderr=subprocess.PIPE, check=True)
    backup.chmod(0o600)
    for name in ['dota-descriptive-patch.service', 'dota-descriptive-patch.timer']:
        target = Path('/etc/systemd/system') / name
        assert not target.exists(), 'existing_unit'
        shutil.copyfile(source / name, target)
        target.chmod(0o644)
    run(['systemctl', 'daemon-reload'])
    run(['systemd-analyze', 'verify', '/etc/systemd/system/dota-descriptive-patch.service', '/etc/systemd/system/dota-descriptive-patch.timer'])
    run(['systemctl', 'start', 'dota-descriptive-patch.service'])
    status = json.loads(Path('/var/lib/dota-descriptive-history/status.json').read_text())
    assert status['maps'] == 52 and status['reviewed'] == 52 and status['build'] == 'idle' and status['replay'] == 'idle'
    run(['systemctl', 'enable', '--now', 'dota-descriptive-patch.timer'])
    report = {'format': 'descriptive-vps-install-v1', 'codeSha256': args.code_sha, 'sourceSha256': args.snapshot_sha,
        'import': first, 'repeat': second, 'readOnlyRoles': checks, 'initialCycle': status,
        'backupSha256': hashlib.sha256(backup.read_bytes()).hexdigest(), 'sharedRuntime': '/opt/dota-dl30',
        'timerEnabled': run(['systemctl', 'is-enabled', 'dota-descriptive-patch.timer']).strip() == 'enabled'}
    (DATA / 'install-report.json').write_text(json.dumps(report, indent=2) + '\n')
    (DATA / 'install-report.json').chmod(0o600)
    print(json.dumps(report))

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for name in ['code', 'snapshot', 'code-sha', 'snapshot-sha']:
        parser.add_argument('--' + name, required=True)
    install(parser.parse_args())
