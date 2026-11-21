import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createDatabase, SeriesProvisionRepository, sql } from '../../packages/db/dist/index.js';
import { assertIsolatedTarget } from './post-draft-history-replay.mjs';

export async function state(db) {
  return (await sql`SELECT (SELECT count(*) FROM matches)::int AS maps,(SELECT count(*) FROM series)::int AS series,
    (SELECT count(*) FROM provider_ingest_receipts)::int AS receipts,(SELECT count(*) FROM players)::int AS players,
    (SELECT count(*) FROM player_account_evidence)::int AS claims,(SELECT count(*) FROM match_players)::int AS slots,
    (SELECT count(*) FROM v1_model_artifacts)::int AS artifacts,(SELECT count(*) FROM prediction_runs)::int AS predictions`.execute(db)).rows[0];
}
export async function isolated(work) {
  const src=new URL(process.env.DATABASE_URL),dst=new URL(src),name='codex_s304_dry_'+randomBytes(8).toString('hex');
  dst.pathname='/'+name;
  const guard=actual=>assertIsolatedTarget(src.href,dst.href,name,actual);
  guard(name);
  const env={...process.env,PGHOST:src.hostname,PGPORT:src.port||'5432',PGUSER:decodeURIComponent(src.username),
    PGPASSWORD:decodeURIComponent(src.password),PGDATABASE:decodeURIComponent(src.pathname.slice(1))};
  const dir=await mkdtemp(resolve('.tools/bo3-recovery-copy-')),dump=join(dir,'source.dump');
  const run=async(binary,args)=>{
    try {await promisify(execFile)(resolve('.tools/pgsql/bin',binary+'.exe'),args,{env,windowsHide:true,timeout:300000});}
    catch(e){throw Error(binary+' failed: '+e.code);}
  };
  const source=createDatabase(src.href);
  let db,created=false;
  try {
    const before=await state(source);
    await run('pg_dump',['--format=custom','--no-owner','--file',dump]);
    await sql`CREATE DATABASE ${sql.id(name)} TEMPLATE template0`.execute(source);created=true;
    await run('pg_restore',['--exit-on-error','--no-owner','--dbname',name,dump]);
    db=createDatabase(dst.href);guard((await sql`SELECT current_database() AS name`.execute(db)).rows[0].name);
    assert.deepEqual(await state(db),before);
    const result=await work(db,before);
    assert.deepEqual(await state(source),before);
    return result;
  } finally {
    try {await db?.destroy();if(created){guard(name);await sql`DROP DATABASE ${sql.id(name)}`.execute(source);}}
    finally {await source.destroy();await unlink(dump).catch(e=>{if(e.code!=='ENOENT') throw e;});await rmdir(dir);}
  }
}
export async function ingest(db,importer,batch,ids) {
  const accepted=[],declined=[],native=new Set(),blocks=[];
  for(const id of ids) {
    if(!batch.observations.has(id)){declined.push({id,status:'detail_mismatch'});continue;}
    const r=await importer.ingest(id);
    if(r.status==='accepted'){accepted.push(id);native.add(batch.metadata.get(id).series_id);}
    else declined.push({id,status:r.status});
  }
  const repo=new SeriesProvisionRepository(db);
  for(const id of [...native].sort()) {
    const req={providerSeriesIds:[id],snapshotAt:new Date().toISOString()},p=await repo.preview(req);
    if(p.status==='ready') await repo.apply(req,p.fingerprint);
    else blocks.push({seriesId:id,status:p.status,reasons:p.groups.flatMap(g=>g.reasons)});
  }
  for(const id of accepted) assert.equal((await importer.ingest(id)).status,'accepted',id);
  return {accepted,declined,blocks};
}
