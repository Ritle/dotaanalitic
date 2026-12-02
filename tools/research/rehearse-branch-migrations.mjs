import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { canonicalMigrationSql, isHistoricalCrlfChecksum } from '../../scripts/lib/historical-migration-checksum.mjs';

const [peer, input, pgBin, output] = process.argv.slice(2);
assert(peer && input && pgBin && output, 'Expected peer checkout, dump (or - for template0), PostgreSQL bin directory and new report path');
const root = fileURLToPath(new URL('../../', import.meta.url));
const target = new URL(process.env.DATABASE_URL);
assert(['localhost', '127.0.0.1'].includes(target.hostname));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const ident = s => '"' + s.replaceAll('"', '""') + '"';
const connection = db => { const url = new URL(target); url.pathname = '/' + db; return url.href; };
const pgEnv = { ...process.env, PGHOST:target.hostname, PGPORT:target.port || '5432',
  PGUSER:decodeURIComponent(target.username), PGPASSWORD:decodeURIComponent(target.password) };
const branches = { pc1:root, pc2:resolve(peer) };
const gitHead = cwd => execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
const sources = new Map();
for (const checkout of Object.values(branches)) {
  const dir = join(checkout,'packages/db/migrations');
  for (const name of (await readdir(dir)).filter(n => /^\d+_.*\.sql$/.test(n))) {
    const sql = canonicalMigrationSql(name, await readFile(join(dir,name),'utf8'));
    if (sources.has(name)) assert.equal(sha(sources.get(name)),sha(sql),name);
    sources.set(name,sql);
  }
}
function pgTool(name,args) {
  return execFileSync(join(resolve(pgBin),name + (process.platform === 'win32' ? '.exe' : '')),args,
    {env:pgEnv,encoding:'utf8',windowsHide:true,maxBuffer:64*1024*1024});
}
function migrate(branch, db) {
  const stdout = execFileSync(process.execPath,['scripts/migrate.mjs'],{cwd:branches[branch],
    env:{...process.env,DATABASE_URL:connection(db)},encoding:'utf8',windowsHide:true});
  return stdout.split(/\r?\n/).filter(s=>s.startsWith('APPLIED ')).map(s=>s.slice(8));
}
async function inventory(client) {
  const result = {};
  const { rows } = await client.query(`SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','S')
    ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`);
  for (const {schema,name,kind} of rows) {
    if (schema==='public' && name==='schema_migrations') continue;
    const table = ident(schema)+'.'+ident(name);
    if (kind==='S') result[table]=(await client.query('SELECT last_value::text, is_called FROM '+table)).rows[0];
    else result[table]=(await client.query(`SELECT count(*)::int AS n,
      encode(sha256(convert_to(coalesce(string_agg(h,'' ORDER BY h COLLATE "C"),''),'UTF8')),'hex') AS sha256
      FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS h FROM ${table} t) s`)).rows[0];
  }
  return result;
}
const ledger = async client => (await client.query(
  'SELECT filename,checksum,applied_at::text FROM schema_migrations ORDER BY filename COLLATE "C"')).rows;
function schemaObjects(db) {
  // Dump object order can follow creation OIDs. Compare each named object's DDL.
  const text = pgTool('pg_dump',['--schema-only','--no-owner','--no-acl','--no-password','-d',db]).replaceAll('\r\n','\n');
  const chunks = text.split(/^--\n-- Name: /m).slice(1);
  assert(chunks.length > 0);
  const objects = new Map();
  for (const chunk of chunks) {
    const [key,...lines] = chunk.split('\n');
    assert(!objects.has(key),key);
    const ddl = lines.join('\n').split('-- PostgreSQL database dump complete')[0]
      .replace(/^\\(?:un)?restrict .*$/gm,'').replace(/\n--\s*$/,'').trim();
    // pg_dump emits session settings between objects according to output order.
    const normalized = ddl.replace(/^SET (?:default_tablespace|default_table_access_method) = .*;\n?/gm,'').trim();
    objects.set(key,sha(normalized));
  }
  return Object.fromEntries([...objects].sort(([a],[b])=>a<b?-1:1));
}
async function rehearse(admin, order) {
  const db = 'pc1_merge_rehearsal_'+randomUUID().replaceAll('-','');
  await admin.query('CREATE DATABASE '+ident(db)+' TEMPLATE template0');
  const identity = async () => (await admin.query('SELECT oid::text FROM pg_database WHERE datname=$1',[db])).rows[0]?.oid;
  const oid = await identity();
  const client = new pg.Client({connectionString:connection(db)});
  let connected = false;
  try {
    if (input !== '-') pgTool('pg_restore',['--exit-on-error','--single-transaction','--no-owner','--no-acl','--no-password','-d',db,resolve(input)]);
    await client.connect(); connected = true;
    await client.query("SET TIME ZONE 'UTC'");
    const original = input==='-' ? [] : await ledger(client);
    const before = await inventory(client);
    const applied = [];
    for (const branch of order) applied.push(migrate(branch,db));
    const after = await ledger(client);
    assert.deepEqual(after.filter(r=>original.some(prev=>prev.filename===r.filename)),original);
    assert.equal(after.length,sources.size);
    for (const {filename,checksum} of after) {
      assert(sources.has(filename),filename);
      const sql=sources.get(filename);
      assert(sha(sql)===checksum || isHistoricalCrlfChecksum(filename,sql,checksum),filename);
    }
    const data = await inventory(client);
    for (const key of Object.keys(before)) assert.deepEqual(data[key],before[key],key);
    for (const branch of order) assert.deepEqual(migrate(branch,db),[],branch+' retry');
    assert.deepEqual(await ledger(client),after);
    assert.deepEqual(await inventory(client),data);
    const schema = schemaObjects(db);
    const checksumLedger = after.map(({filename,checksum})=>({filename,checksum}));
    const originalTables = Object.entries(before).filter(([,v])=>'n' in v);
    return {schema,data,checksumLedger,summary:{order,applied,retryApplied:0,originalLedger:original.length,
      originalTables:originalTables.length,originalRows:originalTables.reduce((n,[,v])=>n+v.n,0),
      originalSequences:Object.keys(before).length-originalTables.length,
      sourceTables:Object.fromEntries(originalTables.filter(([name])=>/series|lineup_template|catalogue_bindings|bo[35]_/.test(name)))}};
  } finally {
    try { if (connected) await client.end(); }
    finally {
      assert.equal(await identity(),oid);
      await admin.query('DROP DATABASE '+ident(db));
    }
  }
}

const admin = new pg.Client({connectionString:connection('postgres')});
await admin.connect();
try {
  const first = await rehearse(admin,['pc1','pc2']);
  const second = await rehearse(admin,['pc2','pc1']);
  assert.deepEqual(first.checksumLedger,second.checksumLedger,'migration ledger differs by order');
  assert.deepEqual(first.data,second.data,'data or sequences differ by order');
  for (const key of new Set([...Object.keys(first.schema),...Object.keys(second.schema)])) {
    assert.equal(first.schema[key],second.schema[key],'schema differs by order: '+key);
  }
  const report={format:'pc1-pc2-migration-rehearsal-v1',heads:Object.fromEntries(Object.entries(branches).map(([k,v])=>[k,gitHead(v)])),
    dumpSha256:input==='-'?null:sha(await readFile(input)),orders:[first.summary,second.summary],
    finalMigrations:sources.size,ledgerSha256:sha(JSON.stringify(first.checksumLedger)),
    schemaObjects:Object.keys(first.schema).length,schemaSha256:sha(JSON.stringify(first.schema)),dataSha256:sha(JSON.stringify(first.data))};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(output,report.finalMigrations,report.schemaSha256);
} finally { await admin.end(); }
