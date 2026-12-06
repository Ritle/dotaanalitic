import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {checkBootstrapContents,derived,operationalFields as fields,sessionSettings} from './operational-copy-projection.mjs';
const keys={
  provider_team_catalogue:['provider','external_team_id'],role_profile_bindings:['owner_user_id','request_id'],
  tournament_history_organizations:['decision_id'],stage_history_organizations:['decision_id']
};
const editable={
  app_users:['updated_at'],teams:['name','tag','updated_at','synced_at'],players:['nickname','updated_at','synced_at'],
  player_comparison_accounts:['revoked_at'],tournament_history_organizations:['revoked_at'],stage_history_organizations:['revoked_at']
};
export async function readLatestOperationalReceipt(db) {
  const {rows}=await db.query('SELECT revision::text,tables FROM operations_sync.receipts AS receipt ORDER BY receipt.revision DESC LIMIT 1');
  return rows[0];
}
const digest=expression=>`encode(sha256(convert_to((${expression})::text,'UTF8')),'hex')`;
const epoch=field=>`(extract(epoch FROM ${field})*1000000)::bigint::text`;
function layout(table) {
  const columns=fields[table].split(' ').join(',');
  const key=`jsonb_build_array(${(keys[table]??['id']).map(k=>k+'::text').join(',')})::text`;
  return {columns,key,projection:`(SELECT ${columns} FROM public.${table}) r`};
}

export async function operationalIndex(db,table) {
  const {key,projection}=layout(table);
  const changes=editable[table];
  const synced=changes?.includes('synced_at')?epoch('synced_at'):'NULL::text';
  const meta=changes ? `,${digest('to_jsonb(r)-ARRAY['+changes.map(k=>"'"+k+"'").join(',')+']::text[]')} AS fixed,
    ${changes.includes('revoked_at') ? 'revoked_at IS NOT NULL AS revoked' : epoch('updated_at')+' AS updated,'+synced+' AS synced'}` : '';
  const {rows}=await db.query(`SELECT ${key} AS key,${digest('to_jsonb(r)')} AS hash ${meta}
    FROM ${projection} ORDER BY (${key}) COLLATE "C"`);
  const entries=new Map(rows.map(row=>[row.key,row]));
  assert.equal(entries.size,rows.length,'nonunique key in '+table);
  return {entries,summary:summarizeEntries(rows)};
}

// Keep the PostgreSQL C-collation order of the index when verifying a receipt.
export function summarizeEntries(rows) {
  const hash=createHash('sha256');
  for (const row of rows) hash.update(JSON.stringify([row.key,row.hash])+'\n');
  return {count:rows.length,sha256:hash.digest('hex')};
}

export function changesFor(table,source,target) {
  const insert=[],update=[];
  for (const [key,old] of target) {
    const row=source.get(key);
    assert(row,'source missing an existing row in '+table);
    if (row.hash===old.hash) continue;
    assert(editable[table] && old.fixed===row.fixed,'conflicting existing revision in '+table);
    if (editable[table].includes('revoked_at')) {
      assert(!old.revoked && row.revoked,'stale or conflicting revocation in '+table);
    } else {
      const time=v=>v==null?-1n:BigInt(v);
      assert(time(row.updated)>=time(old.updated) && time(row.synced)>=time(old.synced) &&
        (time(row.updated)>time(old.updated) || time(row.synced)>time(old.synced)),'stale metadata in '+table);
    }
    update.push(old);
  }
  for (const [key,row] of source) if (!target.has(key)) insert.push(row);
  assert(table!=='app_users' || !insert.length,'operator account provisioning is separate');
  return {insert,update};
}

async function copyRows(source,target,table,rows,updating) {
  const {columns,key,projection}=layout(table);
  for (let offset=0;offset<rows.length;offset+=32) {
    const batch=rows.slice(offset,offset+32);
    const ids=batch.map(r=>r.key);
    const content=await source.query(`SELECT to_jsonb(r)::text AS body FROM ${projection} WHERE ${key}=ANY($1::text[])`,[ids]);
    assert.equal(content.rowCount,batch.length);
    const payload='['+content.rows.map(r=>r.body).join(',')+']';
    const input=`jsonb_populate_recordset(NULL::public.${table},$1::jsonb) n`;
    if (updating) {
      const where=(keys[table]??['id']).map(k=>`o.${k}=n.${k}`).join(' AND ');
      const previous=batch.map(r=>r.hash);
      const oldProjection=`(SELECT ${columns.split(',').map(k=>'o.'+k).join(',')})`;
      const result=await target.query(`UPDATE public.${table} o SET ${editable[table].map(k=>k+'=n.'+k).join(',')}
        FROM ${input} WHERE ${where} AND (SELECT ${digest('to_jsonb(p)')} FROM ${oldProjection} p)=ANY($2::text[])`,[payload,previous]);
      assert.equal(result.rowCount,batch.length,'concurrent change in '+table);
    } else if (derived[table]) {
      const result=await target.query('SELECT operations_sync.append_observations($1,$2::jsonb) AS count',[table,payload]);
      assert.equal(result.rows[0].count,batch.length);
    } else {
      const result=await target.query(`INSERT INTO public.${table} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM ${input}`,[payload]);
      assert.equal(result.rowCount,batch.length);
    }
  }
}

async function checkTarget(db) {
  const {rows:[row]}=await db.query('SELECT current_database() AS name,current_user AS role');
  assert.equal(row.name,'dota_operations_stage');
  return row.role;
}

export async function syncTable(source,target,table,expected,beforeFirstChange) {
  assert(Object.hasOwn(fields,table));
  const from=await operationalIndex(source,table), to=await operationalIndex(target,table);
  if (expected) assert.deepEqual(to.summary,expected,'destination diverged in '+table);
  const {update,insert}=changesFor(table,from.entries,to.entries);
  if (update.length || insert.length) {
    if (beforeFirstChange) await beforeFirstChange();
    // A revocation can release a unique active slot needed by the next decision.
    await copyRows(source,target,table,update,true);
    await copyRows(source,target,table,insert,false);
    assert.deepEqual((await operationalIndex(target,table)).summary,from.summary,'delivery mismatch in '+table);
  }
  return {summary:from.summary,inserted:insert.length,updated:update.length};
}

export async function auditCurrent(target) {
  await target.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await target.query(sessionSettings);
    await checkTarget(target);
    const installed=(await target.query("SELECT to_regclass('operations_sync.receipts') AS receipts")).rows[0].receipts;
    const head=installed && await readLatestOperationalReceipt(target);
    if (!head) return await checkBootstrapContents(target);
    for (const table of Object.keys(fields)) assert.deepEqual((await operationalIndex(target,table)).summary,head.tables[table],'server revision mismatch in '+table);
    return {snapshot:'pc1-operational-sync-v1',revision:head.revision,verifiedTables:Object.keys(fields).length};
  } finally { await target.query('ROLLBACK'); }
}

export async function synchronize(source,target) {
  await target.query('BEGIN');
  try {
    await target.query(sessionSettings);
    assert.equal(await checkTarget(target),'dota_operations_sync');
    await target.query("SET LOCAL lock_timeout='20s'; SET LOCAL statement_timeout='2min'");
    // Take the source snapshot only after the previous publisher has committed.
    await target.query('SELECT pg_advisory_xact_lock(42261304)');
    const head=await readLatestOperationalReceipt(target);
    if (head) assert.deepEqual(Object.keys(head.tables).sort(),Object.keys(fields).sort(),'invalid receipt scope');
    // A freshly restored exact copy can seed its own receipt. A first *delta*
    // needs the independently pinned bootstrap before any row has been changed.
    let verifyOrigin=head?undefined:()=>checkBootstrapContents(target);
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      await source.query(sessionSettings);
      assert.equal((await source.query('SELECT current_database() AS name')).rows[0].name,'dota_analytics');
      const tables={},changes={};
      for (const table of Object.keys(fields)) {
        const {summary,inserted,updated}=await syncTable(source,target,table,head?.tables[table],verifyOrigin);
        if (updated || inserted) {
          verifyOrigin=undefined;
          changes[table]={inserted,updated};
        }
        tables[table]=summary;
      }
      let revision=head?.revision;
      if (!head || Object.keys(changes).length) {
        const {rows}=await target.query(`INSERT INTO operations_sync.receipts(revision,tables,changes)
          VALUES ($1,$2,$3) RETURNING revision::text`,[String(BigInt(revision??0)+1n),tables,changes]);
        revision=rows[0].revision;
      }
      await target.query('COMMIT');
      return {revision,changes,verifiedTables:Object.keys(fields).length};
    } finally { await source.query('ROLLBACK'); }
  } catch (error) { await target.query('ROLLBACK'); throw error; }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const urls=['DATABASE_URL','OPERATIONS_SYNC_URL'].map(key=>new URL(process.env[key]));
  for (const url of urls) assert(['127.0.0.1','localhost'].includes(url.hostname));
  if (process.env.CATALOGUE_TUNNEL_PORT) {
    assert.equal(process.env.CATALOGUE_TUNNEL_PORT,'55435');
    urls[1].port='55435';
  }
  const clients=urls.map(url=>new pg.Client({connectionString:url.href,connectionTimeoutMillis:10000}));
  try {
    for (const client of clients) await client.connect();
    console.log(JSON.stringify(await synchronize(...clients)));
  } catch(error) {
    // Provider data and connection strings never belong in the scheduled task log.
    console.error('operational_sync_failed',error.code??error.name,
      error.code==='ERR_ASSERTION'?error.message.split('\n')[0]:'');
    process.exitCode=1;
  } finally { await Promise.allSettled(clients.map(c=>c.end())); }
}
