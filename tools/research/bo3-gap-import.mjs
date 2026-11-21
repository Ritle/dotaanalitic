import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, link, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, createDatabase, IdentityProvisioner, prepareReleaseHistory, SeriesProvisionRepository,
  sql, V1DataRepository } from '../../packages/db/dist/index.js';
import { IngestionService } from '../../packages/ingestion/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { assertIsolatedTarget } from './post-draft-history-replay.mjs';
import { cached, sha } from './wallachia-prior-replay-inputs.mjs';
import { loadProfile } from './wallachia-profile-history.mjs';

const reviewedSha = '1713ea1dc16a69b7d150730f9283f42e9331cd1975837b3d23d6710785a80fb1';
const baselineRuns = {wallachia:'eef3a1ed4383966cebfa8936c39347669a0b2f55897c65a193c41628c63f8b61',
  'four-edition':'868e29735738d84e25db79b682bd4814ef8b82b9455e1e4dbaf97b34cadb0870'};
const codePath = 'tools/research/bo3-gap-import.mjs';
const digest = obj => sha(canonicalContextJson(obj));
async function pinned(path, expected) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes),expected,path);
  return JSON.parse(path.endsWith('.gz') ? gunzipSync(bytes) : bytes);
}

// Generated database UUIDs and audit timestamps change on replay. Compare every
// eligible Elo observation, including native series, ordered identities, outcome and source hash.
export function historySignature(prepared) {
  const maps = prepared.history.maps.map(m=>({
    matchId:m.matchId,seriesKey:m.seriesKey,startedAtUs:m.startedAtUs,completedAtUs:m.completedAtUs,
    teamA:m.teamA,teamB:m.teamB,teamAWon:m.teamAWon,isPro:m.isPro,payloadSha256:m.payloadSha256,
    fetchedAtUs:m.fetchedAtUs,
  })).sort((a,b)=>a.matchId.localeCompare(b.matchId));
  return {maps:maps.length,eligibleSha256:digest(maps),candidateIdsSha256:digest(prepared.inventory.source.candidates.map(m=>m.matchId).sort()),
    identityLinksSha256:digest(prepared.history.identities.map(i=>[i.externalAccountId,i.playerId,i.status,i.evidenceRef]).sort()),
    metadataSha256:digest(prepared.inventory.metadata),warmupFromAtUs:prepared.history.warmupFromAtUs};
}

async function state(db) {
  return (await sql`SELECT (SELECT count(*) FROM matches)::int AS maps,(SELECT count(*) FROM series)::int AS series,
    (SELECT count(*) FROM provider_ingest_receipts)::int AS receipts,(SELECT count(*) FROM players)::int AS players,
    (SELECT count(*) FROM player_account_evidence)::int AS claims,(SELECT count(*) FROM match_players)::int AS slots,
    (SELECT count(*) FROM v1_model_artifacts)::int AS artifacts,(SELECT count(*) FROM prediction_runs)::int AS predictions`.execute(db)).rows[0];
}
async function applyProfiles(db, ids, refs) {
  const provisioner = new IdentityProvisioner(db);
  for (const id of ids) {
    const {ref,review}=await loadProfile(id);
    if (refs) assert.equal(ref.captureSha256,refs.get(id).captureSha256);
    assert(review);
    const preview=await provisioner.preview(review);
    assert.notEqual(preview.status,'blocked',id);
    await provisioner.apply(review,preview.fingerprint);
  }
}
async function ingest(db, entries, catalogs) {
  const observations=new Map();
  for (const [id,hash] of entries) {
    const obs=await cached(id);
    assert.equal(obs.source.payloadSha256,hash);
    observations.set(id,obs);
  }
  const importer=new IngestionService(db,{getHeroes:async()=>catalogs.heroes,getLeagues:async()=>catalogs.leagues,
    getMatchSource:async id=>{assert(observations.has(id));return observations.get(id);}});
  const accepted=[],declined=[],series=new Set(),blocks=[];
  for (const [id,obs] of observations) {
    const r=await importer.ingest(id);
    if(r.status==='accepted') {
      accepted.push(id);
      const native=String(obs.data.series_id);
      if(/^[1-9]\d*$/.test(native)) series.add(native);
    } else declined.push({id,status:r.status});
  }
  const repo=new SeriesProvisionRepository(db);
  for(const id of [...series].sort()) {
    const request={providerSeriesIds:[id],snapshotAt:new Date().toISOString()};
    const preview=await repo.preview(request);
    if(preview.status==='ready') await repo.apply(request,preview.fingerprint);
    else blocks.push({id,reasons:preview.groups.flatMap(g=>g.reasons)});
  }
  for(const id of accepted) assert.equal((await importer.ingest(id)).status,'accepted');
  const before=await state(db);
  for(const id of accepted) assert.equal((await importer.ingest(id)).duplicate,true,id);
  const after=await state(db);
  for(const k of ['maps','slots','series','claims','players','artifacts','predictions']) assert.equal(after[k],before[k],k);
  return {accepted,declined,blocks,duplicatesVerified:accepted.length};
}

async function checkUse(scope,prepared,assessments,audit) {
  const regPath='docs/evidence/s3-09-'+scope+'-bo3-registration.json';
  const reg=await pinned(regPath,audit.snapshotSources[regPath]);
  const excluded=new Set(reg.rows.flatMap(r=>r.mapIds));
  if(scope==='four-edition') {
    for(const [f,h] of Object.entries(reg.sources).filter(([f])=>f.endsWith('-membership.json.gz'))) {
      for(const m of (await pinned(f,h)).maps.data) excluded.add(m.match_id);
    }
  } else {
    const file='docs/evidence/s3-09-wallachia-series-registers.json.gz';
    const raw=(await pinned(file,reg.sources[file])).find(r=>r.path==='.tools/s309-wallachia-series-graph.json');
    assert.equal(sha(raw.content),raw.sha256);
    for(const m of JSON.parse(raw.content).opendota.rows) excluded.add(m.match_id);
  }
  const bySeries=new Map(),result=[];
  for(const r of assessments) for(const use of r.contexts.find(c=>c.scope===scope).uses) {
    const list=bySeries.get(use.series)??[];
    list.push({id:r.matchId,account:use.account,before:use.before});bySeries.set(use.series,list);
    assert(!excluded.has(r.matchId));
  }
  const {history}=prepared;
  const allowed=history.maps.filter(m=>!excluded.has(m.matchId));
  for(const r of reg.rows.filter(r=>bySeries.has(r.seriesId))) {
    const cutoff=BigInt(r.scenario.cutoffAtUs);
    const body={...history,maps:allowed.filter(m=>BigInt(m.startedAtUs)<cutoff && BigInt(m.completedAtUs)<cutoff)};
    delete body.sourceFingerprint;
    const feature=createV1FeatureBuilder({...body,sourceFingerprint:digest(body)})(r.scenario);
    const used=new Set(feature.history.usedMatchIds);
    const playerIds=new Set([...feature.teamA,...feature.teamB].map(p=>p.accountId));
    for(const u of bySeries.get(r.seriesId)) {
      assert(playerIds.has(u.account) && BigInt(u.before)*1000000n===cutoff);
      result.push({series:r.seriesId,account:u.account,matchId:u.id,used:used.has(u.id),featureStatus:feature.status,
        reasons:feature.history.excludedMaps.find(m=>m.matchId===u.id)?.reasons??[]});
    }
  }
  assert.equal(result.length,[...bySeries.values()].flat().length);
  return result;
}

async function saveOnce(file,bytes) {
  // A previous interrupted run can leave a complete inventory without its receipt.
  // Publish the receipt only after the inventory has been written to its own unique path.
  const temp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
  try {await writeFile(temp,bytes,{flag:'wx',flush:true});await link(temp,file);}
  finally {await unlink(temp).catch(e=>{if(e.code!=='ENOENT') throw e;});}
}

async function run(scope, mode) {
  assert(Object.hasOwn(baselineRuns,scope) && ['import','verify'].includes(mode));
  const details=await pinned('docs/evidence/s3-09-bo3-gap-details.json',reviewedSha);
  const audit=await pinned('docs/evidence/s3-09-bo3-gap-audit.json',details.auditSha256);
  const rows=details.assessments.filter(r=>r.contexts.some(c=>c.scope===scope));
  const output='docs/evidence/s3-09-bo3-gap-import-'+scope+'.json';
  const suffix=scope==='wallachia'?'':'-four-edition';
  const original=await pinned('.tools/s309-wallachia-replayed-import-profiles'+suffix+'.json',baselineRuns[scope]);
  assert.equal(original.inventory.sha256,details.inventories[scope]);
  const baseline=prepareReleaseHistory(await pinned(original.inventory.path,original.inventory.sha256));
  const expected=historySignature(baseline);
  const proofSha=sha(await readFile(codePath));
  if(mode==='verify') {
    const receipt=JSON.parse(await readFile(output));
    assert.equal(receipt.codeSha256,proofSha);
    assert.equal(receipt.detailsSha256,reviewedSha);
    assert.deepEqual(receipt.baseline,expected);
    const prepared=prepareReleaseHistory(await pinned(receipt.inventory.path,receipt.inventory.sha256));
    assert.deepEqual(await checkUse(scope,prepared,rows,audit),receipt.uses);
    for(const r of rows) {
      const eligible=prepared.history.maps.find(m=>m.matchId===r.matchId);
      assert.equal(!!eligible,receipt.eligible.includes(r.matchId));
      if(eligible) assert.equal(eligible.payloadSha256,r.source.payloadSha256);
    }
    console.log(mode,scope,receipt.eligible.length,receipt.uses.filter(u=>u.used).length);
    return;
  }
  try {await access(output);throw Error('Receipt already exists: '+output);} catch(e){if(e.code!=='ENOENT')throw e;}
  const sourceUrl=new URL(process.env.DATABASE_URL),copyUrl=new URL(sourceUrl);
  const name='codex_s304_dry_'+randomBytes(8).toString('hex');
  copyUrl.pathname='/'+name;
  const guard=actual=>assertIsolatedTarget(sourceUrl.toString(),copyUrl.toString(),name,actual);
  guard(name);
  const source=createDatabase(sourceUrl.toString());
  const env={...process.env,PGHOST:sourceUrl.hostname,PGPORT:sourceUrl.port||'5432',PGUSER:decodeURIComponent(sourceUrl.username),
    PGPASSWORD:decodeURIComponent(sourceUrl.password),PGDATABASE:decodeURIComponent(sourceUrl.pathname.slice(1))};
  async function pg(binary,args) {
    try {await promisify(execFile)(resolve('.tools/pgsql/bin',binary+'.exe'),args,{env,windowsHide:true,timeout:300000});}
    catch(e){throw Error(binary+' failed: '+e.code);}
  }
  let temp,dump,clone,created=false;
  try {
    const before=await state(source);
    temp=await mkdtemp(resolve('.tools/bo3-gap-copy-'));dump=join(temp,'source.dump');
    await pg('pg_dump',['--format=custom','--no-owner','--file',dump]);
    await sql`CREATE DATABASE ${sql.id(name)} TEMPLATE template0`.execute(source);created=true;
    await pg('pg_restore',['--exit-on-error','--no-owner','--dbname',name,dump]);
    clone=createDatabase(copyUrl.toString());
    guard((await sql`SELECT current_database() AS name`.execute(clone)).rows[0].name);
    assert.deepEqual(await state(clone),before);
    const catalogs={heroes:await cached('heroes'),leagues:await cached('leagues')};
    const exportInventory=async()=>{
      const snapshotAt=new Date().toISOString();
      return new V1DataRepository(clone).exportReleaseInventory({fromAt:baseline.inventory.source.request.fromAt,
        toAt:snapshotAt,snapshotAt,maxMaps:5000},[{path:codePath,sha256:proofSha}]);
    };
    await applyProfiles(clone,original.profileAudit.accounts);
    console.log(scope,'replaying',original.accepted.length,'baseline maps');
    const replay=await ingest(clone,original.accepted.map(id=>[id,original.fetchedMapHashes[id]]),catalogs);
    assert.deepEqual(replay.accepted,original.accepted);
    const actual=historySignature(prepareReleaseHistory(await exportInventory()));
    assert.deepEqual(actual,expected,'baseline Elo history differs: '+JSON.stringify({actual,expected}));
    console.log(scope,'baseline verified');
    const ctx=rows.map(r=>r.contexts.find(c=>c.scope===scope));
    assert(ctx.every(c=>c.status!=='blocked'));
    const accounts=[...new Set(ctx.flatMap(c=>c.players.filter(p=>p.basis==='numeric_profile_to_provision').map(p=>p.account)))];
    await applyProfiles(clone,accounts,new Map(details.profiles.map(p=>[p.id,p])));
    const imported=await ingest(clone,rows.map(r=>[r.matchId,r.source.payloadSha256]),catalogs);
    const inventory=await exportInventory(), prepared=prepareReleaseHistory(inventory);
    const wanted=new Set(rows.map(r=>r.matchId));
    const oldIds=new Set(baseline.history.maps.map(m=>m.matchId)),now=new Set(prepared.history.maps.map(m=>m.matchId));
    const eligible=rows.filter(r=>now.has(r.matchId)).map(r=>r.matchId);
    const ineligible=prepared.assessments.filter(r=>wanted.has(r.matchId) && !now.has(r.matchId));
    for(const map of prepared.history.maps.filter(m=>wanted.has(m.matchId))) {
      const r=rows.find(r=>r.matchId===map.matchId),meta=prepared.inventory.metadata.find(m=>m.matchId===map.matchId);
      assert.equal(map.payloadSha256,r.source.payloadSha256);
      assert.equal(map.teamAWon?meta.radiantProviderTeamId:meta.direProviderTeamId,r.winnerTeamId);
      assert.equal(map.seriesKey,'opendota:'+r.seriesId);
      const members=r.contexts.find(c=>c.scope===scope).players;
      assert.deepEqual([...map.teamA,...map.teamB].map(p=>p.accountId),members.map(p=>p.account));
    }
    const uses=await checkUse(scope,prepared,rows,audit);
    const after=await state(clone);
    assert.equal(after.maps,before.maps+original.accepted.length+imported.accepted.length);
    assert.equal(after.artifacts,before.artifacts);assert.equal(after.predictions,before.predictions);
    assert.deepEqual(await state(source),before);
    const bytes=Buffer.from(JSON.stringify(inventory)+'\n'), hash=sha(bytes);
    const inventoryPath='.tools/s309-bo3-gap-import-'+scope+'-'+hash.slice(0,16)+'.json';
    await saveOnce(inventoryPath,bytes);
    const report={format:'s309-isolated-gap-import-v1',scope,detailsSha256:reviewedSha,codeSha256:proofSha,
      baselineManifestSha256:baselineRuns[scope],originalInventorySha256:original.inventory.sha256,baseline:actual,
      sourceBeforeAndAfter:before,copyAfter:after,accounts,requested:[...wanted],imported,eligible,ineligible,
      otherNewlyEligible:[...now].filter(id=>!wanted.has(id)&&!oldIds.has(id)),lostPreviouslyEligible:[...oldIds].filter(id=>!now.has(id)),
      uses,inventory:{path:inventoryPath,sha256:hash},targetSeriesScored:0,activated:false};
    await saveOnce(output,JSON.stringify(report,null,2)+'\n');
    console.log(mode,scope,'eligible',eligible.length,'uses',uses.filter(u=>u.used).length+'/'+uses.length);
  } finally {
    try {
      await clone?.destroy();
      if(created){guard(name);await sql`DROP DATABASE ${sql.id(name)}`.execute(source);}
    } finally {
      await source.destroy();
      if(dump) await unlink(dump).catch(e=>{if(e.code!=='ENOENT')throw e;});
      if(temp) await rmdir(temp);
    }
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  assert.equal(process.argv.length,4);
  await run(process.argv[3],process.argv[2]);
}
