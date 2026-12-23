"""Install the bounded raw OpenDota importer in the descriptive archive only."""
import argparse
import grp
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
ROOT = Path('/opt/dota-descriptive-history/tools/research/descriptive-vps')
FILES = {'opendota.mjs', 'opendota-import.mjs', 'opendota-schema.sql', 'feed.mjs', 'install-opendota.py',
         'reviewed-qualifiers.mjs', 'reviewed-qualifiers.json', 'replay-origin.sql'}
def run(args):
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout
def q(text):
    return run(['runuser', '-u', 'postgres', '--', 'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-d', 'dota_descriptive_history', '-c', text])
def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()
def install(a):
    assert digest(a.archive) == a.sha256 and digest(a.batch) == a.batch_sha256
    assert digest(ROOT / 'feed.mjs') == a.previous_feed_sha256
    assert q('SELECT purpose FROM descriptive_archive_control').strip() == 'descriptive-only'
    assert not q("SELECT to_regclass('public.descriptive_opendota_batches')").strip()
    assert all(not (ROOT / name).exists() for name in FILES - {'feed.mjs'})
    directory = Path('/var/lib/dota-descriptive-bootstrap/opendota-dl30-20261220')
    directory.mkdir(mode=0o750)
    os.chown(directory, 0, grp.getgrnam('postgres').gr_gid)
    directory.chmod(0o750)
    with (directory / 'before.dump').open('xb') as out:
        subprocess.run(['runuser', '-u', 'postgres', '--', 'pg_dump', '-Fc', '-d', 'dota_descriptive_history'], stdout=out, check=True)
    (directory / 'before.dump').chmod(0o600)
    shutil.copyfile(ROOT / 'feed.mjs', directory / 'feed-before.mjs')
    batch = directory / 'input.json'
    shutil.copyfile(a.batch, batch)
    os.chown(batch, 0, grp.getgrnam('postgres').gr_gid)
    batch.chmod(0o640)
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
             "await import('file:///opt/dota-descriptive-history/tools/research/descriptive-vps/opendota.mjs')"])
        q('BEGIN; SET ROLE dota_descriptive_owner;\n' + (ROOT / 'opendota-schema.sql').read_text() +
          '\n' + (ROOT / 'replay-origin.sql').read_text() +
          '\nGRANT SELECT ON descriptive_opendota_batches,descriptive_replay_origins TO "dota-descriptive",dota_registry_pc1,dota_registry_pc2; COMMIT;')
        command = ['runuser', '-u', 'postgres', '--', 'env',
                   'DESCRIPTIVE_TARGET_URL=postgresql:///dota_descriptive_history?host=/var/run/postgresql',
                   '/opt/dota-dl30-runtime/bin/node', str(ROOT / 'opendota-import.mjs'), str(batch), a.batch_sha256]
        first, repeat = json.loads(run(command)), json.loads(run(command))
        assert first['maps'] == 35 and repeat['imported'] == 0 and repeat['existing'] == 35 and repeat['queued'] == 0
        readonly = q("SELECT bool_and(NOT has_table_privilege(r, 'descriptive_opendota_batches','INSERT,UPDATE,DELETE,TRUNCATE')) FROM unnest(ARRAY['dota_registry_pc1','dota_registry_pc2']) r").strip()
        assert readonly == 't'
        report = {'format': 'descriptive-opendota-deployment-v1', 'codeSha256': a.sha256,
                  'first': first, 'repeat': repeat, 'operatorReadOnly': True, 'backup': str(directory / 'before.dump')}
        (directory / 'report.json').write_text(json.dumps(report, indent=2))
        print(json.dumps(report))
    finally:
        run(['systemctl', 'start', 'dota-descriptive-feed.timer'])
if __name__ == '__main__':
    p = argparse.ArgumentParser()
    for name in ['archive', 'sha256', 'batch', 'batch-sha256', 'previous-feed-sha256']:
        p.add_argument('--' + name, required=True)
    install(p.parse_args())
