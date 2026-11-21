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
import { cached, sha } from './wallachia-prior-replay-inputs.mjs';
import { historySignature } from './bo3-gap-import.mjs';
import { pinned, queueDetails, queueHash, saveOnce } from './bo3-history-queue-details.mjs';

export const receiptPath='docs/evidence/s3-09-bo3-queue-import.json';
export const originalPath='.tools/s309-wallachia-local-inventory-r1.json';
const codePath='tools/research/bo3-queue-import.mjs';
async function state(db) {
  return (await sql`SELECT (SELECT count(*) FROM matches)::int AS maps,(SELECT count(*) FROM series)::int AS series,
    (SELECT count(*) FROM provider_ingest_receipts)::int AS receipts,(SELECT count(*) FROM players)::int AS players,
    (SELECT count(*) FROM player_account_evidence)::int AS claims,(SELECT count(*) FROM match_players)::int AS slots,
    (SELECT count(*) FROM v1_model_artifacts)::int AS artifacts,(SELECT count(*) FROM prediction_runs)::int AS predictions`.execute(db)).rows[0];
}
async function inCopy(work) {
  const src=new URL(process.env.DATABASE_URL),dst=new URL(src),name='codex_s304_dry_'+randomBytes(8).toString('hex');
  dst.pathname='/'+name;
  const guard=actual=>assertIsolatedTarget(src.href,dst.href,name,actual);
  guard(name);
  const env={...process.env,PGHOST:src.hostname,PGPORT:src.port||'5432',PGUSER:decodeURIComponent(src.username),
    PGPASSWORD:decodeURIComponent(src.password),PGDATABASE:decodeURIComponent(src.pathname.slice(1))};
  async function pg(binary,args) {
    try {await promisify(execFile)(resolve('.tools/pgsql/bin',binary+'.exe'),args,{env,windowsHide:true,timeout:300000});}
    catch(e){throw Error(binary+' failed: '+e.code);}
  }
  const source=createDatabase(src.href),temp=await mkdtemp(resolve('.tools/bo3-queue-copy-')),dump=join(temp,'source.dump');
  let clone,created=false;
  try {
    const before=await state(source);
    await pg('pg_dump',['--format=custom','--no-owner','--file',dump]);
    await sql`CREATE DATABASE ${sql.id(name)} TEMPLATE template0`.execute(source);created=true;
    await pg('pg_restore',['--exit-on-error','--no-owner','--dbname',name,dump]);
    clone=createDatabase(dst.href);
    guard((await sql`SELECT current_database() AS name`.execute(clone)).rows[0].name);
    assert.deepEqual(await state(clone),before);
    const result=await work(clone,before);
    assert.deepEqual(await state(source),before);
    return result;
  } finally {
    try {
      await clone?.destroy();
      if(created){guard(name);await sql`DROP DATABASE ${sql.id(name)}`.execute(source);}
    } finally {
      await source.destroy();
      await unlink(dump).catch(e=>{if(e.code!=='ENOENT') throw e;});
      await rmdir(temp);
    }
  }
}
async function importQueue() {
  try {await access(receiptPath);throw Error('Existing queue receipt');} catch(e){if(e.code!=='ENOENT') throw e;}
  const {q,observations,details,metadata}=await queueDetails();
  const uniformPath='docs/evidence/s3-09-bo3-uniform-history.json',uniform=await pinned(uniformPath,q.sources[uniformPath]);
  const baseline=prepareReleaseHistory(await pinned(originalPath,uniform.sources[originalPath]));
  const codeSha256=sha(await readFile(codePath));
  const receipt=await inCopy(async(db,before)=>{
    async function inventory() {
      const snapshotAt=new Date().toISOString();
      return new V1DataRepository(db).exportReleaseInventory({fromAt:baseline.inventory.source.request.fromAt,
        toAt:snapshotAt,snapshotAt,maxMaps:5000},[{path:codePath,sha256:codeSha256}]);
    }
    assert.deepEqual(historySignature(prepareReleaseHistory(await inventory())),historySignature(baseline));
    console.log('Clone baseline matches registered inventory');
    const heroes=await cached('heroes'),leagues=await cached('leagues');
    const importer=new IngestionService(db,{getHeroes:async()=>heroes,getLeagues:async()=>leagues,
      getMatchSource:async id=>{assert(observations.has(id));return observations.get(id);}});
    const series=new SeriesProvisionRepository(db),allAccepted=[],phases={};
    for(const [phase,ids] of [['cache',q.queue.cachedIds],['full',q.queue.downloadIds]]) {
      const accepted=[],declined=[],seriesBlocks=[],native=new Set();
      for(const id of ids) {
        if(!observations.has(id)){declined.push({id,status:'failed_detail_check'});continue;}
        const r=await importer.ingest(id);
        if(r.status!=='accepted'){declined.push({id,status:r.status});continue;}
        accepted.push(id);native.add(metadata.get(id).series_id);
      }
      console.log(phase,'accepted',accepted.length);
      for(const seriesId of [...native].sort()) {
        const request={providerSeriesIds:[seriesId],snapshotAt:new Date().toISOString()};
        const preview=await series.preview(request);
        if(preview.status==='ready') await series.apply(request,preview.fingerprint);
        else seriesBlocks.push({seriesId,status:preview.status,reasons:preview.groups.flatMap(g=>g.reasons)});
      }
      allAccepted.push(...accepted);
      for(const id of allAccepted) assert.equal((await importer.ingest(id)).status,'accepted',id);
      const stable=await state(db);
      for(const id of allAccepted) assert.equal((await importer.ingest(id)).duplicate,true,id);
      assert.deepEqual(await state(db),stable);
      const inv=await inventory(),prepared=prepareReleaseHistory(inv),maps=new Map(prepared.history.maps.map(m=>[m.matchId,m]));
      const meta=new Map(inv.metadata.map(m=>[m.matchId,m]));
      const eligible=[],ineligible=[];
      for(const id of allAccepted) {
        const m=maps.get(id),raw=details.find(r=>r.id===id);
        if(!m){ineligible.push({id,reasons:prepared.assessments.find(a=>a.matchId===id)?.reasons??[]});continue;}
        assert.equal(m.payloadSha256,raw.payloadSha256);
        assert.equal(m.seriesKey,'opendota:'+raw.seriesId);
        assert.equal(m.teamAWon?meta.get(id).radiantProviderTeamId:meta.get(id).direProviderTeamId,raw.winningTeamId);
        assert.deepEqual([...m.teamA,...m.teamB].map(p=>p.accountId).sort(),metadata.get(id).slots.map(s=>s[1]).sort());
        eligible.push(id);
      }
      const bytes=JSON.stringify(inv)+'\n',hash=sha(bytes),path='.tools/s309-bo3-queue-'+phase+'-'+hash.slice(0,16)+'.json';
      await saveOnce(path,bytes);
      assert.equal(stable.artifacts,before.artifacts); assert.equal(stable.predictions,before.predictions);
      phases[phase]={accepted,declined,seriesBlocks,duplicatesVerified:allAccepted.length,stable,eligible,ineligible,
        inventory:{path,sha256:hash},history:historySignature(prepared),
        lostBaseline:baseline.history.maps.filter(m=>!maps.has(m.matchId)).map(m=>m.matchId)};
      console.log(phase,'eligible',eligible.length,'of',allAccepted.length);
    }
    return {format:'bo3-queue-import-v1',queueHash,codeSha256,detailCodeSha256:sha(await readFile('tools/research/bo3-history-queue-details.mjs')),
      baselineInventorySha256:uniform.sources[originalPath],sourceBeforeAndAfter:before,details,phases,targetSeriesScored:0,activated:false};
  });
  await saveOnce(receiptPath,JSON.stringify(receipt,null,2)+'\n');
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await importQueue();
