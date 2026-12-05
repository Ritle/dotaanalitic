import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {derived, operationalFields, sessionSettings, fingerprint} from './operational-copy-projection.mjs';
import {operationalIndex, summarizeEntries, syncTable} from './sync-operational-copy.mjs';

const schedule = 'upcoming_source_observations';
const readiness = 'bo3_readiness_observations';
const scheduleIds = ['257','258','259','260','261'];
const names = Object.keys(operationalFields);

async function verifyAdditions(source, copy, receipt) {
  assert.equal(receipt.revision, '9');
  assert.deepEqual(Object.keys(receipt.tables).sort(), [...names].sort());
  const linked = await copy.query(`SELECT id::text, schedule_observation_id::text AS parent
    FROM public.bo3_readiness_observations WHERE schedule_observation_id=ANY($1::bigint[])`, [scheduleIds]);
  for (const id of scheduleIds) assert.equal(linked.rows.filter(row=>row.parent===id).length,20);
  const added = {
    [schedule]: scheduleIds,
    [readiness]: linked.rows.map(row=>row.id)
  };
  const tables = {};
  for (const table of names) {
    const current = await operationalIndex(copy,table);
    const keys = new Set((added[table]??[]).map(id=>JSON.stringify([id])));
    const original = [...current.entries.values()].filter(row=>!keys.has(row.key));
    assert.deepEqual(summarizeEntries(original),receipt.tables[table],'old receipt mismatch in '+table);
    if (keys.size) {
      const local = await operationalIndex(source,table);
      for (const key of keys) {
        const observed = current.entries.get(key);
        assert(observed && local.entries.get(key)?.hash===observed.hash,'additional row mismatch in '+table);
      }
    }
    tables[table] = current.summary;
  }
  return tables;
}

async function cloneProjections(remote,copy) {
  for (const [table,fields] of Object.entries(operationalFields)) {
    const columns = fields.split(' ').join(',');
    const trigger = derived[table];
    if (trigger) await copy.query(`ALTER TABLE public.${table} DISABLE TRIGGER ${trigger}`);
    const author = table==='app_users';
    const original = await fingerprint(remote,table,columns, async batch=>{
      await copy.query(`INSERT INTO public.${table} (${columns}${author?',password_hash':''})
        OVERRIDING SYSTEM VALUE SELECT ${columns}${author?",'!locked-operational-copy-no-login!'":''}
        FROM jsonb_populate_recordset(NULL::public.${table},$1::jsonb)`, ['['+batch.join(',')+']']);
    });
    if (trigger) await copy.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`);
    assert.deepEqual(await fingerprint(copy,table,columns),original,'copy mismatch in '+table);
  }
}

const localUrl = new URL(process.env.DATABASE_URL);
const remoteUrl = new URL(process.env.OPERATIONS_SYNC_URL);
assert(['127.0.0.1','localhost'].includes(localUrl.hostname) && localUrl.pathname==='/dota_analytics');
assert(['127.0.0.1','localhost'].includes(remoteUrl.hostname) && remoteUrl.pathname==='/dota_operations_stage');
if (process.env.REHEARSAL_TUNNEL_PORT) remoteUrl.port=process.env.REHEARSAL_TUNNEL_PORT;
const name = 'codex_ops_rehearsal_'+randomBytes(8).toString('hex');
const copyUrl = new URL(localUrl);
copyUrl.pathname='/'+name;
const [admin,source,remote,copy] = [localUrl,localUrl,remoteUrl,copyUrl].map(url=>
  new pg.Client({connectionString:url.href,connectionTimeoutMillis:10000}));
let created = false;
try {
  await admin.connect();
  await admin.query('CREATE DATABASE '+name);
  created = true;
  execFileSync(process.execPath,[fileURLToPath(new URL('../../scripts/migrate.mjs',import.meta.url))],
    {env:{...process.env,DATABASE_URL:copyUrl.href},stdio:'pipe',windowsHide:true});
  for (const client of [source,remote,copy]) await client.connect();
  for (const client of [source,remote]) await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await copy.query('BEGIN');
  for (const client of [source,remote,copy]) await client.query(sessionSettings);
  const receipt = (await remote.query('SELECT revision::text,tables FROM operations_sync.receipts ORDER BY revision DESC LIMIT 1')).rows[0];
  assert.equal(receipt.revision,'9');
  await cloneProjections(remote,copy);
  await remote.query('ROLLBACK');

  // Exercise the same insert function and derived triggers as a regular delivery.
  const install = await readFile(new URL('./install-operational-sync.sql',import.meta.url),'utf8');
  const definition = install.match(/CREATE OR REPLACE FUNCTION operations_sync\.append_observations[\s\S]*?END \$\$;/);
  const receipts = install.match(/CREATE TABLE IF NOT EXISTS operations_sync\.receipts[\s\S]*?\n\);/);
  assert(definition && receipts);
  await copy.query('CREATE SCHEMA operations_sync');
  await copy.query(receipts[0]);
  await copy.query(definition[0]);
  const saveReceipt = (revision,tables,changes)=>copy.query(
    'INSERT INTO operations_sync.receipts(revision,tables,changes) VALUES ($1,$2,$3)',[revision,tables,changes]);
  await saveReceipt(9,receipt.tables,{});
  const first=(await copy.query('SELECT min(id)::text AS id FROM public.upcoming_source_observations')).rows[0].id;
  for (const [id,expectedError] of [[first,/old receipt mismatch/],[scheduleIds[0],/additional row mismatch/]]) {
    await copy.query('SAVEPOINT simulate_conflict');
    await copy.query('ALTER TABLE public.upcoming_source_observations DISABLE TRIGGER trg_upcoming_source_observations_immutable');
    const changed=await copy.query("UPDATE public.upcoming_source_observations SET recorded_at=recorded_at+interval '1 microsecond' WHERE id=$1",[id]);
    assert.equal(changed.rowCount,1);
    await assert.rejects(verifyAdditions(source,copy,receipt),expectedError);
    await copy.query('ROLLBACK TO SAVEPOINT simulate_conflict');
    await copy.query('RELEASE SAVEPOINT simulate_conflict');
  }
  const tables = await verifyAdditions(source,copy,receipt);
  await saveReceipt(10,tables,{adopted:{[schedule]:5,[readiness]:100}});
  const changes = {};
  await saveReceipt(11,tables,changes);
  await copy.query('COMMIT');
  const persisted=(await copy.query('SELECT tables FROM operations_sync.receipts WHERE revision=11')).rows[0].tables;
  await copy.query('BEGIN');
  await copy.query(sessionSettings);
  for (const table of names) {
    const result = await syncTable(source,copy,table,persisted[table]);
    if (result.inserted || result.updated) changes[table]={inserted:result.inserted,updated:result.updated};
    tables[table]=result.summary;
  }
  for (const table of names) {
    const result = await syncTable(source,copy,table,tables[table]);
    assert.equal(result.inserted+result.updated,0);
    assert.deepEqual(result.summary,(await operationalIndex(source,table)).summary);
  }
  await copy.query('COMMIT');
  console.log(JSON.stringify({verifiedTables:names.length,adoptedSchedules:5,adoptedReadiness:100,
    receiptRevision:receipt.revision,localFinalRevision:11,rejectedConflicts:2,repeatWrites:0,changes}));
} finally {
  try {
    await Promise.allSettled([source,remote,copy].map(c=>c.end()));
    if (created) await admin.query('DROP DATABASE '+name);
  } finally {await admin.end();}
}
