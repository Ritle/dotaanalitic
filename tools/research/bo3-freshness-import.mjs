import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createDatabase, prepareReleaseHistory, SeriesProvisionRepository, sql, V1DataRepository } from '../../packages/db/dist/index.js';
import { IngestionService } from '../../packages/ingestion/dist/index.js';
import { assertIsolatedTarget } from './post-draft-history-replay.mjs';
import { historySignature } from './bo3-gap-import.mjs';
import { cached,sha } from './wallachia-prior-replay-inputs.mjs';
import { queueDetails,pinned,saveOnce } from './bo3-history-queue-details.mjs';
import { freshnessDetails,freshnessHash,prefix } from './bo3-freshness-details.mjs';

export const importPath=prefix+'freshness-import.json';
const codePath='tools/research/bo3-freshness-import.mjs';
async function state(db) {
  return (await sql`SELECT (SELECT count(*) FROM matches)::int AS maps,(SELECT count(*) FROM series)::int AS series,
    (SELECT count(*) FROM provider_ingest_receipts)::int AS receipts,(SELECT count(*) FROM players)::int AS players,
    (SELECT count(*) FROM player_account_evidence)::int AS claims,(SELECT count(*) FROM match_players)::int AS slots,
    (SELECT count(*) FROM v1_model_artifacts)::int AS artifacts,(SELECT count(*) FROM prediction_runs)::int AS predictions`.execute(db)).rows[0];
}
async function isolated(work) {
  const src=new URL(process.env.DATABASE_URL),dst=new URL(src),name='codex_s304_dry_'+randomBytes(8).toString('hex');
  dst.pathname='/'+name;
  const guard=actual=>assertIsolatedTarget(src.href,dst.href,name,actual);
  guard(name);
  const env={...process.env,PGHOST:src.hostname,PGPORT:src.port||'5432',PGUSER:decodeURIComponent(src.username),
    PGPASSWORD:decodeURIComponent(src.password),PGDATABASE:decodeURIComponent(src.pathname.slice(1))};
  const dir=await mkdtemp(resolve('.tools/bo3-freshness-copy-')),dump=join(dir,'source.dump');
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
async function ingest(db,importer,batch,ids) {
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
async function build() {
  try {await access(importPath);throw Error('Existing immutable import receipt');} catch(e){if(e.code!=='ENOENT') throw e;}
  const fresh=await freshnessDetails(),first=await queueDetails(),coverage=await pinned(prefix+'queue-coverage.json',fresh.plan.coverageHash);
  const old=await pinned(prefix+'queue-import.json',coverage.receiptSha256),codeSha256=sha(await readFile(codePath));
  assert.deepEqual(first.details,old.details);
  assert.deepEqual(fresh.plan.inventory,old.phases.full.inventory);
  const base=await pinned(fresh.plan.inventory.path,fresh.plan.inventory.sha256);
  const result=await isolated(async(db,before)=>{
    const heroes=await cached('heroes'),leagues=await cached('leagues');
    const all=new Map([...first.observations,...fresh.observations]);
    assert.equal(all.size,first.observations.size+fresh.observations.size);
    const importer=new IngestionService(db,{getHeroes:async()=>heroes,getLeagues:async()=>leagues,
      getMatchSource:async id=>{assert(all.has(id));return all.get(id);}});
    const inventory=()=>{
      const snapshotAt=new Date().toISOString();
      return new V1DataRepository(db).exportReleaseInventory({fromAt:base.source.request.fromAt,toAt:snapshotAt,snapshotAt,maxMaps:5000},
        [{path:codePath,sha256:codeSha256}]);
    };
    for(const [phase,ids] of [['cache',first.q.queue.cachedIds],['full',first.q.queue.downloadIds]]) {
      const r=await ingest(db,importer,first,ids);
      assert.deepEqual(r.accepted,old.phases[phase].accepted);assert.deepEqual(r.declined,old.phases[phase].declined);
    }
    const replay=historySignature(prepareReleaseHistory(await inventory()));
    assert.deepEqual(replay,old.phases.full.history);
    console.log('Reproduced original history',replay.maps);
    const added=await ingest(db,importer,fresh,[...fresh.plan.totals.cacheIds,...fresh.plan.totals.fetchIds]);
    const stable=await state(db);
    for(const id of added.accepted) {
      const r=await importer.ingest(id);assert.equal(r.status,'accepted',id);assert.equal(r.duplicate,true,id);
    }
    assert.deepEqual(await state(db),stable);assert.equal(before.artifacts,stable.artifacts);assert.equal(before.predictions,stable.predictions);
    const inv=await inventory(),prepared=prepareReleaseHistory(inv);
    const eligible=new Map(prepared.history.maps.map(m=>[m.matchId,m])),meta=new Map(inv.metadata.map(m=>[m.matchId,m]));
    const details=new Map(fresh.details.map(d=>[d.id,d])),eligibleIds=[],ineligible=[];
    for(const id of added.accepted) {
      const m=eligible.get(id),src=details.get(id);
      if(!m){ineligible.push({id,reasons:prepared.assessments.find(a=>a.matchId===id)?.reasons??[]});continue;}
      assert.equal(m.payloadSha256,src.payloadSha256);assert.equal(m.seriesKey,'opendota:'+src.seriesId);
      assert.equal(m.teamAWon?meta.get(id).radiantProviderTeamId:meta.get(id).direProviderTeamId,src.winningTeamId);
      const indexed=fresh.metadata.get(id);
      assert.deepEqual([...m.teamA,...m.teamB].map(p=>p.accountId),indexed.slots.map(s=>s[1]));
      assert.equal(BigInt(m.completedAtUs),BigInt(indexed.start_time+indexed.duration)*1000000n);
      eligibleIds.push(id);
    }
    const bytes=JSON.stringify(inv)+'\n',hash=sha(bytes),path='.tools/s309-bo3-refresh-'+hash.slice(0,16)+'.json';
    await saveOnce(path,bytes);
    return {format:'bo3-freshness-import-v1',freshnessHash,priorReceiptSha256:coverage.receiptSha256,codeSha256,
      detailCodeSha256:sha(await readFile('tools/research/bo3-freshness-details.mjs')),sourceBeforeAndAfter:before,
      replay,details:fresh.details,...added,duplicatesVerified:added.accepted.length,stable,eligibleIds,ineligible,
      lostBaseline:prepareReleaseHistory(base).history.maps.filter(m=>!eligible.has(m.matchId)).map(m=>m.matchId),
      history:historySignature(prepared),inventory:{path,sha256:hash},targetSeriesScored:0,activated:false};
  });
  await saveOnce(importPath,JSON.stringify(result,null,2)+'\n');
  console.log('Imported',result.accepted.length,'eligible',result.eligibleIds.length,'duplicates',result.duplicatesVerified);
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await build();
