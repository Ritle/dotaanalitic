"""One-off, pinned EPL SEA release. See docs/REVIEWED_VALVE_RELEASE.md.

Run on the VPS as root, only from the reviewed staging directory. A trial,
verified off-host backup receipt and unchanged production pins precede apply.
This is deliberately not the first-install helper or a general deployment API.
"""
import datetime
import grp
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

if not __debug__:
    raise RuntimeError('Assertions must be enabled')
os.umask(0o077)
BASE = Path('/var/lib/dota-descriptive-bootstrap/epl-sea-20261226')
ROOT = Path('/opt/dota-descriptive-history/tools/research/descriptive-vps')
DB = 'dota_descriptive_history'
PG = ['runuser', '-u', 'postgres', '--']
NODE = '/opt/dota-dl30-runtime/bin/node'
INPUT = '3850571d6cd6e319b540561b4fbb7499ef0e151b3e587b4f794456a928e9264c'
STORED = 'aee53ad5ad1e3b3d7b9ccbb35e1a1017a99978acca348a091b6011da6ad691bb'
EXPOSURE = '0f3e6e12a5fbe23f45fcdf9ca69fb2c31e45df551e7ef51fc67ffa9f3b8c0cbd'
REVIEW = '1501371f962937aede8b80fe589796965ab41b1308bf5a0450a8b2b3ed288731'
NAMES = ['valve.mjs', 'reviewed-valve.mjs', 'reviewed-valve.json']
TIMERS = ['dota-descriptive-feed.timer', 'dota-descriptive-patch.timer']


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(command):
    return subprocess.run(command, check=True, capture_output=True, text=True).stdout.strip()


def q(database, statement):
    return run(PG + ['psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-d', database, '-c', statement])


def save(name, value):
    with (BASE / name).open('x') as out:
        out.write(json.dumps(value, indent=2) + '\n')


def readable(path):
    os.chown(path, 0, grp.getgrnam('postgres').gr_gid)
    path.chmod(0o750 if path.is_dir() else 0o640)


def fingerprint(database, table, where='TRUE'):
    return q(database, f"SELECT count(*) || ':' || encode(sha256(convert_to(COALESCE("
             f"string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text),''),'UTF8')),'hex') "
             f"FROM {table} t WHERE {where}")


def outside_archive():
    tables = ['preparation_authority.account_five_selections', 'preparation_authority.general_lineups',
              'public.research_cohort_claims', 'public.research_cohort_receipts',
              'public.training_dataset_versions', 'public.training_dataset_maps',
              'public.conditional_registrations', 'public.conditional_real_registrations',
              'public.dl30_registrations']
    return {t: fingerprint('dota_operations_stage', t) for t in tables
            if q('dota_operations_stage', f"SELECT to_regclass('{t}') IS NOT NULL") == 't'}


def preserve(database):
    return {t: fingerprint(database, t, where) for t, where in [
        ('matches', f'id NOT IN {SCOPE}'), ('match_players', f'match_id NOT IN {SCOPE}'),
        ('descriptive_valve_receipts', f'match_id NOT IN {SCOPE}'),
        ('descriptive_valve_batches', f"sha256 <> '{STORED}'"),
        ('provider_ingest_receipts', 'TRUE'), ('descriptive_opendota_batches', 'TRUE')]}


def preflight(database):
    assert q(database, 'SELECT purpose FROM descriptive_archive_control') == 'descriptive-only'
    assert q(database, f'SELECT count(*) FROM descriptive_feed_allowed_maps WHERE match_id IN {SCOPE}') == '19'
    assert q(database, f'SELECT count(*) FROM matches WHERE id IN {SCOPE}') == '0'
    assert q(database, f'SELECT count(*) FROM descriptive_valve_receipts WHERE match_id IN {SCOPE}') == '0'
    assert q(database, f"SELECT count(*) FROM descriptive_valve_batches WHERE sha256='{STORED}'") == '0'


def backup(name):
    path = BASE / name
    with path.open('xb') as output:
        subprocess.run(PG + ['pg_dump', '-Fc', '-d', DB], check=True, stdout=output)
    readable(path)
    run(PG + ['pg_restore', '-l', str(path)])
    return dict(path=str(path), sha256=sha(path), bytes=path.stat().st_size)


def check(database, source):
    preflight(database)
    before = preserve(database)
    count_before = int(q(database, 'SELECT count(*) FROM matches'))
    command = PG + ['env', 'DESCRIPTIVE_TARGET_URL=postgresql:///' + database + '?host=/var/run/postgresql',
                    NODE, str(source / 'valve-import.mjs'), str(PACKET), INPUT]
    first = json.loads(run(command))
    first_rows = {t: fingerprint(database, t) for t in ['matches', 'match_players',
                  'descriptive_valve_receipts', 'descriptive_valve_batches']}
    repeat = json.loads(run(command))
    assert first['sha256'] == repeat['sha256'] == STORED
    assert [first[k] for k in ['sourceMaps', 'imported', 'existing', 'valveReview']] == [19, 19, 0, REVIEW]
    assert [repeat[k] for k in ['sourceMaps', 'imported', 'existing', 'valveReview']] == [19, 0, 19, REVIEW]
    assert first['providerRequests'] == repeat['providerRequests'] == 0
    assert first_rows == {t: fingerprint(database, t) for t in first_rows}, 'repeat_changed_rows'
    assert before == preserve(database), 'existing_archive_rows_changed'
    assert int(q(database, 'SELECT count(*) FROM matches')) == count_before + 19
    assert q(database, f"SELECT count(DISTINCT m.id),count(*) FROM matches m JOIN match_players p ON p.match_id=m.id "
             f"WHERE m.id IN {SCOPE} AND m.is_pro AND m.ingest_state='accepted'") == '19|190'
    stored_text = q(database, f"SELECT snapshot_text FROM descriptive_valve_batches WHERE sha256='{STORED}'")
    assert hashlib.sha256(stored_text.encode()).hexdigest() == STORED
    stored = json.loads(stored_text)
    assert stored['eligibility']['providerTier'] == 'excluded'
    assert stored['eligibility']['review'] == CATALOGUE[0]
    for item in json.loads(stored['archive']['rawBody'])['items']:
        match_id = str(json.loads(item['rawBody'])['match_id'])
        receipt = json.loads(q(database, "SELECT row_to_json(t) FROM (SELECT payload_sha256,source_url,raw_body "
                              f"FROM descriptive_valve_receipts WHERE match_id={match_id} AND status='accepted' "
                              f"AND batch_sha256='{STORED}') t"))
        assert receipt == dict(payload_sha256=item['receipt']['bodySha256'], source_url=item['receipt']['url'], raw_body=item['rawBody'])
    return dict(first=first, repeat=repeat, mapsBefore=count_before, mapsAfter=count_before + 19,
                playerSlots=190, existingRowsPreserved=True, repeatRowsUnchanged=True,
                originalReceiptsReadBack=19, previousFingerprints=before, providerTier='excluded')


MODE = sys.argv[1] if len(sys.argv) == 2 else None
assert MODE in ['trial', 'apply']
assert Path(__file__).resolve().parent == BASE
PLAN = json.loads((BASE / 'release-plan.json').read_bytes())
assert set(PLAN['new']) == set(NAMES)
for name, expected in PLAN['new'].items():
    assert sha(BASE / name) == expected, 'stage_changed:' + name
for name, expected in PLAN['old'].items():
    assert (sha(ROOT / name) if (ROOT / name).exists() else None) == expected, 'installed_changed:' + name
CATALOGUE = json.loads((BASE / 'reviewed-valve.json').read_bytes())
assert len(CATALOGUE) == 1 and CATALOGUE[0]['exposureSha256'] == EXPOSURE
IDS = [m['id'] for m in CATALOGUE[0]['maps']]
assert len(set(IDS)) == 19 and all(i.isdecimal() for i in IDS)
SCOPE = '(' + ','.join(IDS) + ')'
raw = q('dota_registry', f"SELECT snapshot_text FROM research_exposure_snapshots WHERE sha256='{EXPOSURE}'")
assert hashlib.sha256(raw.encode()).hexdigest() == EXPOSURE
assert set(IDS) == set(json.loads(raw)['inventory']['mapIds'])
assert q('dota_operations_stage', 'SELECT count(*) FROM research_cohort_claims') == '0'
PACKET = BASE / 'batch.json'
if not PACKET.exists():
    payload = bytes.fromhex(q('dota_registry', f"SELECT encode(body,'hex') FROM research_artifacts WHERE sha256='{INPUT}'"))
    assert hashlib.sha256(payload).hexdigest() == INPUT
    with PACKET.open('xb') as output:
        output.write(payload)
assert sha(PACKET) == INPUT
readable(BASE)
readable(PACKET)
preflight(DB)
meta = dict(format='reviewed-valve-vps-release-v1', mode=MODE, inputSha256=INPUT,
            manifestSha256=STORED, reviewSha256=REVIEW, exposureSha256=EXPOSURE, plan=PLAN)
outside = outside_archive()
if MODE == 'trial':
    meta['backup'] = backup('trial.dump')
    runtime = BASE / 'runtime'
    target = runtime / 'tools/research/descriptive-vps'
    os.umask(0o022)
    shutil.copytree(ROOT, target)
    for link in ['apps', 'packages', 'node_modules']:
        (runtime / link).symlink_to(Path('/opt/dota-descriptive-history') / link, target_is_directory=True)
    for name in NAMES:
        shutil.copyfile(BASE / name, target / name)
        (target / name).chmod(0o644)
    os.umask(0o077)
    trial = 'codex_descriptive_' + secrets.token_hex(8)
    run(PG + ['createdb', trial])
    try:
        q('postgres', 'REVOKE CONNECT ON DATABASE ' + trial + ' FROM PUBLIC')
        run(PG + ['pg_restore', '--exit-on-error', '--no-owner', '-d', trial, str(BASE / 'trial.dump')])
        meta.update(check(trial, target))
    finally:
        run(PG + ['dropdb', trial])
    meta['restoredAndRemoved'] = True
else:
    proof = json.loads((BASE / 'trial.json').read_bytes())
    offsite = json.loads((BASE / 'offsite-backup.json').read_bytes())
    assert proof['plan'] == PLAN and proof['restoredAndRemoved'] and proof['first']['sha256'] == STORED
    assert proof['backup']['sha256'] == sha(BASE / 'trial.dump') == offsite['sha256']
    assert offsite['verifiedOnPc1'] is True
    assert all(run(['systemctl', 'is-active', t]) == 'active' for t in TIMERS)
    run(['systemctl', 'stop'] + TIMERS)
    try:
        run(['systemctl', 'stop'] + [t.replace('.timer', '.service') for t in TIMERS])
        preflight(DB)
        meta['backup'] = backup('before-apply.dump')
        for name in NAMES:
            if (ROOT / name).exists():
                shutil.copyfile(ROOT / name, BASE / ('previous-' + name))
            temporary = ROOT / (name + '.epl-sea-next')
            with temporary.open('xb') as output:
                output.write((BASE / name).read_bytes())
            temporary.chmod(0o644)
            assert sha(temporary) == PLAN['new'][name]
            os.replace(temporary, ROOT / name)
        try:
            meta.update(check(DB, ROOT))
        except Exception:
            # Never erase a committed batch. A post-commit check failure requires inspection.
            if q(DB, f"SELECT count(*) FROM descriptive_valve_batches WHERE sha256='{STORED}'") == '0':
                for name in NAMES:
                    if PLAN['old'][name] is None:
                        (ROOT / name).unlink()
                    else:
                        os.replace(BASE / ('previous-' + name), ROOT / name)
            raise
    finally:
        run(['systemctl', 'start'] + TIMERS)
    assert q(DB, "SELECT bool_and(has_table_privilege(r,t,'SELECT') AND NOT has_table_privilege(r,t,'INSERT,UPDATE,DELETE,TRUNCATE')) "
             "FROM unnest(ARRAY['dota_registry_pc1','dota_registry_pc2']) r CROSS JOIN "
             "unnest(ARRAY['matches','match_players','descriptive_valve_batches','descriptive_valve_receipts']) t") == 't'
    meta['operatorsReadOnly'] = True
    meta['timers'] = {t: run(['systemctl', 'is-active', t]) for t in TIMERS}
assert outside == outside_archive(), 'owner_or_research_state_changed'
meta['ownerAndResearchPreserved'] = True
meta['outsideArchiveFingerprints'] = outside
meta['checkedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
save(MODE + '.json', meta)
print(json.dumps(meta))
