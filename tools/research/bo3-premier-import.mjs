import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rmdir,unlink,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {promisify} from 'node:util';
import {gzipSync} from 'node:zlib';
import {createDatabase,sql,IdentityProvisioner,SeriesProvisionRepository,V1DataRepository,prepareReleaseHistory} from '../../packages/db/dist/index.js';
import {IngestionService,HeroesSchema,LeaguesSchema} from '../../packages/ingestion/dist/index.js';
import {assertIsolatedTarget} from './post-draft-history-replay.mjs';
import {sha,pinned,premierScope,replayDetail} from './bo3-premier-details.mjs';

const [out,...extra]=process.argv.slice(2);
assert(out&&!extra.length,'Expected new compressed inventory path');
const rows=await premierScope();
const receipt=await pinned('docs/evidence/s3-09-bo3-premier-map-details.json','ff24189b9c8c900268109cffc81f61303314a46109b7355669c2647224b2da6b');
assert.equal(receipt.details.length,rows.length);
const observations=new Map(rows.map((r,i)=>[r.match_id,replayDetail(r,receipt.details[i])]));
const registryHash='01dc76398591a6a760b5574270c90b976c164f15a433757fbed17d3430055640';
const registry=await pinned('docs/evidence/s3-09-wallachia-account-gaps.json',registryHash);
const valve=await pinned('docs/evidence/s3-09-wallachia-valve-account-gaps.json','8bdaee1ed166dcd637737461c71d00d37869655ed6cc6f11e4a4000b05870849');
const review=await pinned('docs/evidence/s3-09-bo3-history-shortfalls.json','b29331baff5857eba26726c1f296e9459dc06ef428020b9b4e27a224bc17417f');
const [unbound]=review.missingInventoryBindings;
assert.equal(review.missingInventoryBindings.length,1);
const proof=registry.gaps.find(g=>g.account===unbound.account);
assert(proof.steamIdMatches && proof.registryRows===1 && unbound.openDotaEvidence===registry.payloadSha256);
assert(valve.some(v=>v.httpStatus===200 && v.payloadSha256===unbound.valveEvidence && v.rows.some(r=>r.account===proof.account)));
const frozen=await pinned('.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1');
const maxFrozen=frozen.source.identities.reduce((m,i)=>BigInt(i.playerId)>m?BigInt(i.playerId):m,0n);
const sourceUrl=new URL(process.env.DATABASE_URL),name='codex_s304_dry_'+randomBytes(8).toString('hex');
const cloneUrl=new URL(sourceUrl);cloneUrl.pathname='/'+name;
assertIsolatedTarget(sourceUrl.href,cloneUrl.href,name,name);
const source=createDatabase(sourceUrl.href);
const pgEnv={...process.env,PGHOST:sourceUrl.hostname,PGPORT:sourceUrl.port||'5432',PGDATABASE:decodeURIComponent(sourceUrl.pathname.slice(1)),
  PGUSER:decodeURIComponent(sourceUrl.username),PGPASSWORD:decodeURIComponent(sourceUrl.password)};
const run=promisify(execFile);
async function pg(bin,args){
  const executable=process.platform==='win32'?resolve('.tools/pgsql/bin',bin+'.exe'):bin;
  try{await run(executable,args,{env:pgEnv,windowsHide:true,timeout:240000});}
  catch(e){throw new Error(bin+' failed: '+e.code);}
}
async function reference(db,endpoint,schema){
  const r=(await sql`SELECT * FROM provider_reference_snapshots WHERE provider='opendota' AND endpoint=${endpoint}
    ORDER BY fetched_at DESC,id DESC LIMIT 1`.execute(db)).rows[0];
  assert(r,'missing cached '+endpoint);
  return {data:schema.parse(r.source_payload),source:{provider:'opendota',endpoint,adapterVersion:r.adapter_version,
    payloadSha256:r.payload_sha256,fetchedAt:r.fetched_at.toISOString(),knownAt:null,attempts:0}};
}
let clone,scoped,created=false,temp,dump;
try{
  temp=await mkdtemp(resolve('.tools/premier-replay-'));dump=join(temp,'source.dump');
  await pg('pg_dump',['--format=custom','--no-owner','--file',dump]);
  await sql`CREATE DATABASE ${sql.id(name)} TEMPLATE template0`.execute(source);created=true;
  await pg('pg_restore',['--exit-on-error','--no-owner','--dbname',name,dump]);
  clone=createDatabase(cloneUrl.href);
  assertIsolatedTarget(sourceUrl.href,cloneUrl.href,name,(await sql`SELECT current_database() AS n`.execute(clone)).rows[0].n);
  // Reserve IDs already used by the frozen model inventory before creating an account in this copy.
  await sql`SELECT setval('players_id_seq',greatest((SELECT last_value FROM players_id_seq),${String(maxFrozen)}::bigint))`.execute(clone);
  const batch={schemaVersion:1,policyVersion:'reviewed-current-accounts-v1',reviewedAt:new Date().toISOString(),
    source:{reportSha256:registryHash,payloadSha256:registry.payloadSha256,url:'https://api.opendota.com/api/proPlayers',
      knownAt:registry.fetchedAt,fetchedAt:registry.fetchedAt},accounts:[{accountId:proof.account,
      steam64:String(76561197960265728n+BigInt(proof.account)),alias:proof.alias}]};
  const provisioner=new IdentityProvisioner(clone),preview=await provisioner.preview(batch);
  assert.notEqual(preview.status,'blocked');await provisioner.apply(batch,preview.fingerprint);
  const heroes=await reference(clone,'/heroes',HeroesSchema),leagues=await reference(clone,'/leagues',LeaguesSchema);
  const importer=new IngestionService(clone,{getHeroes:async()=>heroes,getLeagues:async()=>leagues,
    getMatchSource:async id=>{assert(observations.has(id));return observations.get(id);}});
  for(const id of observations.keys())assert.equal((await importer.ingest(id)).status,'accepted',id);
  const seriesRepo=new SeriesProvisionRepository(clone);
  for(const id of new Set(rows.map(r=>r.series_id))){
    const request={providerSeriesIds:[id],snapshotAt:new Date().toISOString()},plan=await seriesRepo.preview(request);
    assert.equal(plan.status,'ready',JSON.stringify(plan.groups.map(g=>g.reasons)));await seriesRepo.apply(request,plan.fingerprint);
  }
  for(const id of observations.keys()){
    assert.equal((await importer.ingest(id)).status,'accepted',id);
    assert.equal((await importer.ingest(id)).duplicate,true,id);
  }
  // Scope the normal verifier/exporter to the ten requested maps. No other labels are evaluated.
  await sql`CREATE SCHEMA premier_scope`.execute(clone);
  const literalIds=rows.map(r=>{assert(/^[1-9]\d+$/.test(r.match_id));return sql.lit(r.match_id);});
  await sql`CREATE VIEW premier_scope.matches AS SELECT * FROM public.matches WHERE id IN (${sql.join(literalIds)})`.execute(clone);
  await sql`CREATE VIEW premier_scope.series AS SELECT * FROM public.series WHERE id IN (SELECT series_id FROM premier_scope.matches)`.execute(clone);
  const scopedUrl=new URL(cloneUrl);scopedUrl.searchParams.set('options','-c search_path=premier_scope,public');
  scoped=createDatabase(scopedUrl.href);
  const snapshotAt=new Date().toISOString(),path='tools/research/bo3-premier-import.mjs';
  const inventory=await new V1DataRepository(scoped).exportReleaseInventory({fromAt:'2026-04-01T00:00:00.000Z',
    toAt:'2026-05-01T00:00:00.000Z',snapshotAt,maxMaps:100},[{path,sha256:sha(await readFile(path))}]);
  assert.deepEqual(inventory.metadata.map(m=>m.matchId).sort(),[...observations.keys()].sort());
  const {history,assessments}=prepareReleaseHistory(inventory);
  assert.equal(history.maps.length,10,JSON.stringify(assessments.map(a=>[a.matchId,a.reasons])));
  const bytes=gzipSync(JSON.stringify(inventory)+'\n');
  await writeFile(out,bytes,{flag:'wx'});console.log({verified:history.maps.length,snapshotAt,sha256:sha(bytes)});
}finally{
  await scoped?.destroy(); await clone?.destroy();
  if(created){assertIsolatedTarget(sourceUrl.href,cloneUrl.href,name,name);await sql`DROP DATABASE ${sql.id(name)}`.execute(source);}
  await source.destroy();
  if(dump)await unlink(dump).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(temp)await rmdir(temp);
}
