import assert from 'node:assert/strict';
import {database,derived,fingerprint,operationalFields,sessionSettings} from './operational-copy-projection.mjs';
import {auditCurrent} from './sync-operational-copy.mjs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';

export async function transfer(source, target, mode) {
  assert(['bootstrap','verify'].includes(mode));
  const writing = mode === 'bootstrap';
  await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await target.query(writing ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      for (const db of [source,target]) await db.query(sessionSettings);
      const identify = async db => (await db.query('SELECT current_database() AS name, current_user AS role')).rows[0];
      assert.notEqual((await identify(source)).name, database, 'expected PC1 source');
      const dest = await identify(target);
      assert.equal(dest.name, database, 'isolated operational destination required');
      if (writing) {
        assert.equal(dest.role, 'dota_operations_loader');
        await target.query(`LOCK TABLE ${Object.keys(operationalFields).map(t=>'public.'+t).join(',')} IN SHARE ROW EXCLUSIVE MODE`);
        for (const t of Object.keys(operationalFields)) {
          assert.equal((await target.query(`SELECT 1 FROM public.${t} LIMIT 1`)).rowCount, 0, 'bootstrap requires empty '+t);
        }
      }
      const tables = {};
      for (const [table,fields] of Object.entries(operationalFields)) {
        const columns = fields.split(' ').join(',');
        const trigger = derived[table];
        if (writing && trigger) await target.query(`ALTER TABLE public.${table} DISABLE TRIGGER ${trigger}`);
        const insert = async batch => {
          // A locked placeholder satisfies the schema without copying a password verifier or session.
          const author = table === 'app_users';
          await target.query(`INSERT INTO public.${table} (${columns}${author?',password_hash':''})
            OVERRIDING SYSTEM VALUE SELECT ${columns}${author?",'!locked-operational-copy-no-login!'":''}
            FROM jsonb_populate_recordset(NULL::public.${table},$1::jsonb)`, ['['+batch.join(',')+']']);
        };
        tables[table] = await fingerprint(source,table,columns,writing ? insert : undefined);
        if (writing && trigger) await target.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${trigger}`);
        assert.deepEqual(await fingerprint(target,table,columns), tables[table], 'copy mismatch in '+table);
        if (writing && fields.startsWith('id ')) {
          const {rows:[seq]} = await target.query("SELECT pg_get_serial_sequence($1,'id') AS name", ['public.'+table]);
          if (seq.name) {
            assert(/^public\.[a-z_][a-z0-9_]*$/.test(seq.name));
            const {rows:[row]} = await target.query(`SELECT (coalesce(max(id),0)+1)::text AS next FROM public.${table}`);
            assert(/^[1-9]\d*$/.test(row.next));
            await target.query(`ALTER SEQUENCE ${seq.name} RESTART WITH ${row.next}`);
          }
        }
      }
      await target.query('COMMIT');
      return tables;
    } catch (error) { await target.query('ROLLBACK'); throw error; }
  } finally { await source.query('ROLLBACK'); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [mode,...extra] = process.argv.slice(2);
  assert(!extra.length && ['bootstrap','verify','audit'].includes(mode),'expected bootstrap, verify or audit');
  const keys=mode==='audit'?['RESEARCH_DATABASE_URL']:['DATABASE_URL','OPERATIONS_DATABASE_URL'];
  const clients = keys.map(key=>{
    const url = new URL(process.env[key]);
    assert(['localhost','127.0.0.1'].includes(url.hostname),'local connection or private SSH tunnel required');
    if (mode==='audit') url.pathname='/'+database;
    return new pg.Client({connectionString:url.href,connectionTimeoutMillis:10000});
  });
  try {
    for (const client of clients) await client.connect();
    let result;
    if (mode==='audit') {
      result=await auditCurrent(clients[0]);
    } else result=await transfer(...clients,mode);
    console.log(JSON.stringify(result,null,2));
  } finally { await Promise.allSettled(clients.map(client=>client.end())); }
}
