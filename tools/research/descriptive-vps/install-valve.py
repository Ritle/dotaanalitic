"""One-time deployment of verified Valve receipts into the descriptive archive."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
ROOT = Path('/opt/dota-descriptive-history/tools/research/descriptive-vps')
FILES = {'valve.mjs', 'valve-import.mjs', 'valve-schema.sql', 'feed.mjs', 'install-valve.py',
         'reviewed-valve.mjs', 'reviewed-valve.json'}
DB = 'dota_descriptive_history'
def run(args, **kw):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kw).stdout
def q(text):
    return run(['runuser', '-u', 'postgres', '--', 'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-d', DB, '-c', text])
def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()
def install(a):
    assert digest(a.archive) == a.sha256 and digest(a.batch) == a.batch_sha256
    assert digest(ROOT / 'feed.mjs') == a.previous_feed_sha256
    assert q('SELECT purpose FROM descriptive_archive_control').strip() == 'descriptive-only'
    assert not q("SELECT to_regclass('public.descriptive_valve_receipts')").strip()
    assert all(not (ROOT / name).exists() for name in FILES - {'feed.mjs'})
    directory = Path('/var/lib/dota-descriptive-bootstrap/valve-20261220')
    directory.mkdir(mode=0o700)
    # Local rollback copy; an off-host backup remains a separate requirement.
    with (directory / 'before.dump').open('xb') as out:
        subprocess.run(['runuser', '-u', 'postgres', '--', 'pg_dump', '-Fc', '-d', DB], stdout=out, check=True)
    (directory / 'before.dump').chmod(0o600)
    shutil.copyfile(ROOT / 'feed.mjs', directory / 'feed-before.mjs')
    run(['systemctl', 'stop', 'dota-descriptive-feed.timer', 'dota-descriptive-feed.service'])
    try:
        with tarfile.open(a.archive) as archive:
            members = archive.getmembers()
            assert len(members) == len(FILES) and {m.name for m in members} == FILES
            assert all(m.isfile() and m.size < 1048576 for m in members)
            archive.extractall(ROOT, filter='data')
        for name in FILES:
            (ROOT / name).chmod(0o644)
        run(['/opt/dota-dl30-runtime/bin/node', '--input-type=module', '-e',
             "await import('file:///opt/dota-descriptive-history/tools/research/descriptive-vps/valve.mjs')"])
        q('BEGIN; SET ROLE dota_descriptive_owner;\n' + (ROOT / 'valve-schema.sql').read_text() +
          '\nGRANT SELECT ON descriptive_valve_receipts,descriptive_valve_batches TO "dota-descriptive",dota_registry_pc1,dota_registry_pc2; COMMIT;')
        # A stable readable copy. Contains public provider data, no credentials.
        batch = ROOT / 'valve-dl30-batch.json'
        assert not batch.exists()
        shutil.copyfile(a.batch, batch)
        batch.chmod(0o644)
        command = ['runuser', '-u', 'postgres', '--', 'env',
                   'DESCRIPTIVE_TARGET_URL=postgresql:///dota_descriptive_history?host=/var/run/postgresql',
                   '/opt/dota-dl30-runtime/bin/node', str(ROOT / 'valve-import.mjs'), str(batch), a.batch_sha256]
        first, repeat = json.loads(run(command)), json.loads(run(command))
        assert repeat['imported'] == 0 and repeat['existing'] == first['sourceMaps']
        report = {'format': 'descriptive-valve-deployment-v1', 'codeSha256': a.sha256,
                  'first': first, 'repeat': repeat, 'backup': str(directory / 'before.dump'),
                  'operatorWrites': q("SELECT has_table_privilege('dota_registry_pc1','descriptive_valve_receipts','INSERT') OR has_table_privilege('dota_registry_pc2','descriptive_valve_receipts','UPDATE')").strip()}
        assert report['operatorWrites'] == 'f'
        (directory / 'report.json').write_text(json.dumps(report, indent=2))
        print(json.dumps(report))
    finally:
        run(['systemctl', 'start', 'dota-descriptive-feed.timer'])
if __name__ == '__main__':
    p = argparse.ArgumentParser()
    for name in ['archive', 'sha256', 'batch', 'batch-sha256', 'previous-feed-sha256']:
        p.add_argument('--' + name, required=True)
    install(p.parse_args())
