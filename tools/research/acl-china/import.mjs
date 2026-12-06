import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createDatabase,sql,canonicalContextJson,IdentityProvisioner,SeriesProvisionRepository,MatchContextRepository} from '../../../packages/db/dist/index.js';
import {IngestionService,HeroesSchema,LeaguesSchema,prepareCurrentAccounts,prepareCurrentProfile} from '../../../packages/ingestion/dist/index.js';
import {sourceConnection} from '../../../scripts/lib/local-restore-drill.mjs';
import {baselineDigest,previewSeries} from './state.mjs';
import {verifyPackage,planSeries} from './series-plan.mjs';
import {bindPandaMeeting} from './bind-panda.mjs';
import {verifySideSources,inspectReviewedSide} from './reviewed-side.mjs';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const expectedState='b31c8071728ce2cdaf081b22bb5fa73803286a12601cfe2e7bf19e03ecea1696';
const expectedPlan='3a44c4dfe7de61d3f89314be39d78de861a54867d9cb5d644777c111acd597cc';

async function loadInputs(){
  const directory=join(root,'.tools/acl-apply-pc2-20261206-r4');
  const manifestBytes=await readFile(join(directory,'manifest.json'));
  assert.equal(sha(manifestBytes),'3d92a1e6d305a7fb36ddd35909aa4ea2867323fc735bf7c8f3ae61ad9d2cebf0');
  const manifest=JSON.parse(manifestBytes);
  const pkg=await verifyPackage(join(root,'.tools/acl-apply-pc2-20261206-r5'));
  assert.equal(pkg.manifestSha256,'5e85be32e6d789c22dc0e5bcd4dc3c07690dc257e791193972f03e6964d74f85');
  const bytes=async path=>{
    const data=await readFile(join(directory,path));
    assert.equal(sha(data),manifest.files[path].sha256,path);
    return data;
  };
  const json=async path=>JSON.parse(await bytes(path));
  const protocols=new Map();
  for(const id of manifest.scope.maps){
    const path='acl-batch-rehearsal/map-'+id+'.json';
    const prefix='acl-import-check/map-'+id;
    const protocol=manifest.files[path]?await json(path):{rawBody:(await bytes(prefix+'.raw')).toString(),source:await json(prefix+'.json')};
    assert.equal(sha(protocol.rawBody),protocol.source.payloadSha256);
    assert.equal(protocol.source.endpoint,'/matches/'+id);
    protocols.set(id,protocol);
  }
  const batches=[];
  for(const batch of (await json('acl-identity/review-set.json')).reviews){
    const accounts=batch.accounts.map(a=>a.accountId);
    const registry=batch.policyVersion==='reviewed-current-accounts-v1';
    const source=await bytes('acl-identity/'+(registry?'registry.json':'profile-'+accounts[0]+'.json'));
    const rebuilt=(registry?prepareCurrentAccounts:prepareCurrentProfile)(JSON.parse(source),sha(source),{accountIds:accounts,reviewedAt:batch.reviewedAt}).review;
    assert.equal(canonicalContextJson(rebuilt),canonicalContextJson(batch));
    batches.push(rebuilt);
  }
  const decision=await json('acl-series/review.json');
  const addendumPath='s108-acl-last-map-pc2-20261206-r1.json';
  const addendum=await json(addendumPath);
  const plans=[...decision.ready,{...addendum.series,observedAt:addendum.sources.pandaScore.observedAt,evidenceSha256:manifest.files[addendumPath].sha256}];
  const pandaPath='s108-acl-series-membership-pc2-20261206-r1.json';
  const panda=await json(pandaPath);
  const html=await bytes('sources/dotascore.html'), demo=await bytes('sources/valve-demo-summary.json');
  assert.equal(sha(html),panda.sources.dotaScore.sha256);
  assert.equal(sha(demo),panda.valveReplay.summarySha256);
  const sidePlayers=verifySideSources(html,JSON.parse(demo));
  return {pkg,manifest,plans,protocols,batches,panda,pandaSha:manifest.files[pandaPath].sha256,sidePlayers};
}

// Map 8793172904 predates this import. Only its series link and revision metadata may change.
async function overlapState(tx) {
  const {rows:[map]} = await sql`SELECT md5(to_jsonb(m)::text) AS full,
    md5((to_jsonb(m)-ARRAY['data_revision','updated_at','synced_at','series_id'])::text) AS protected
    FROM matches m WHERE id=8793172904`.execute(tx);
  const {rows:slots} = await sql`SELECT md5(to_jsonb(p)::text) AS digest FROM match_players p
    WHERE match_id=8793172904 ORDER BY player_slot`.execute(tx);
  const {rows:receipts} = await sql`SELECT id::text, md5(to_jsonb(r)::text) AS digest FROM provider_ingest_receipts r
    WHERE canonical_match_id=8793172904 OR provider_match_id='8793172904' ORDER BY r.id`.execute(tx);
  const slotsDigest = slots.map(row=>row.digest);
  return {
    baseline: sha(JSON.stringify([map?.full, slotsDigest, receipts.map(row=>row.digest)])),
    protected: [map?.protected, slotsDigest, receipts.filter(row=>['13034','13035'].includes(row.id))]
  };
}

async function reference(db,endpoint,schema){
  const {rows:[row]}=await sql`SELECT source_payload,adapter_version,payload_sha256,fetched_at
    FROM provider_reference_snapshots WHERE provider='opendota' AND endpoint=${endpoint} ORDER BY fetched_at DESC,id DESC LIMIT 1`.execute(db);
  return {data:schema.parse(row.source_payload),source:{provider:'opendota',endpoint,adapterVersion:row.adapter_version,
    payloadSha256:row.payload_sha256,fetchedAt:row.fetched_at.toISOString(),knownAt:null,attempts:0}};
}

async function applyBatch(tx,inputs){
  const {manifest,pkg,plans}=inputs;
  const heroes=await reference(tx,'/heroes',HeroesSchema),leagues=await reference(tx,'/leagues',LeaguesSchema);
  const importer=new IngestionService(tx,{getHeroes:async()=>heroes,getLeagues:async()=>leagues,
    getMatchSource:async id=>inputs.protocols.get(id)});
  async function ingest(){
    for(const id of manifest.scope.maps){
      const result=await importer.ingest(id);
      assert.equal(result.status,'accepted','ACL_MAP_REJECTED_'+id);
    }
  }
  await ingest();
  const identities=new IdentityProvisioner(tx);
  for(const batch of inputs.batches){
    const plan=await identities.preview(batch);
    assert.notEqual(plan.status,'blocked','ACL_IDENTITY_CONFLICT');
    await identities.apply(batch,plan.fingerprint);
  }
  await ingest();
  const request={providerSeriesIds:plans.map(p=>p.providerSeriesId),snapshotAt:new Date().toISOString(),
    reviewedMeetings:plans.filter(p=>p.pandaScoreMatchId!==null).map(p=>({providerSeriesId:p.providerSeriesId,
      pandaScoreMatchId:p.pandaScoreMatchId,bestOf:p.bestOf,playedMapIds:p.playedMapIds,observedAt:p.observedAt,
      evidenceSha256:p.evidenceSha256??manifest.files['acl-series/review.json'].sha256}))};
  const series=new SeriesProvisionRepository(tx);
  const plan=await series.preview(request);
  assert.equal(plan.status,'ready','ACL_SERIES_NOT_READY');
  for(const group of plan.groups){
    const reviewed=plans.find(p=>p.providerSeriesId===group.providerSeriesId);
    assert.deepEqual([...group.mapIds].sort(),[...reviewed.playedMapIds].sort());
  }
  await series.apply(request,plan.fingerprint);
  await ingest();
  await bindPandaMeeting(tx,inputs.panda,inputs.pandaSha);
  const ready=await previewSeries(tx,pkg,planSeries);
  assert.equal(ready.status,'ready','ACL_PROOF_NOT_READY');
  assert.equal(ready.proposedRevisions,44);
  const context=new MatchContextRepository(tx);
  const fetchedAt=new Date().toISOString();
  for(const row of ready.rows){
    assert.equal(row.status,'would_record');
    await context.append({matchId:row.id,fact:{field:'series_id',value:row.localSeriesId},eventAt:null,knownAt:null,fetchedAt,
      provider:'valve',providerRecordId:row.nativeId,evidenceRef:'sha256:'+pkg.proofSha256,adapterVersion:'acl-reviewed-series-proof-v1',
      availability:'retrospective_fact',earliestStage:'post_match',reviewState:'accepted'});
  }
}

async function verifyCompleted(tx, inputs, plan) {
  assert.equal(plan.status,'already_verified','ACL_FINAL_VERIFICATION_FAILED');
  assert.equal(plan.alreadyVerified,44);
  const ids = plan.rows.map(row=>row.id);
  const {rows:[result]} = await sql`SELECT count(DISTINCT m.id)::int AS verified
    FROM matches m JOIN series s ON s.id=m.series_id JOIN match_field_observations o ON o.match_id=m.id
    WHERE m.id=ANY(${ids}::bigint[]) AND o.field_name='context.series_id'
    AND o.provider='valve' AND o.provider_record_id=s.provider_series_id
    AND o.value=to_jsonb(m.series_id::text) AND o.evidence_ref=${'sha256:'+inputs.pkg.proofSha256}
    AND o.adapter_version='acl-reviewed-series-proof-v1' AND o.review_state='accepted'
    AND o.availability_class='retrospective_fact'`.execute(tx);
  assert.equal(result.verified,44,'ACL_SERIES_PROOFS_CHANGED');
  const {rows:meeting} = await sql`SELECT m.id::text AS "matchId", m.map_number AS "mapNumber"
    FROM matches m JOIN series s ON s.id=m.series_id
    WHERE s.provider='pandascore' AND s.provider_series_id=${inputs.panda.pandaScoreMeetingId}
    ORDER BY m.map_number`.execute(tx);
  assert.deepEqual(meeting,inputs.panda.maps.map(({matchId,mapNumber})=>({matchId,mapNumber})), 'ACL_PANDASCORE_MAPS_CHANGED');
}

// check and apply use the same local target and the same reviewed package.
export async function runImport(url,mode){
  assert(['check','apply'].includes(mode),'Usage: import.mjs [check|apply]');
  const source=sourceConnection(url);
  assert.equal(source.database,'dota_analytics','ACL_WRONG_DATABASE');
  const inputs=await loadInputs();
  const db=createDatabase(source.url);
  try{
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET LOCAL TIME ZONE 'Europe/Moscow'`.execute(tx);
      await sql`SET LOCAL lock_timeout='5s'`.execute(tx);
      if(mode==='apply'){
        // Lock before the first snapshot and hold through COMMIT.
        await sql`LOCK TABLE matches, match_players, provider_ingest_receipts, series, schema_migrations, teams, heroes,
          leagues, players, player_external_accounts, player_account_evidence, player_alias_history, identity_registry_state,
          provider_reference_snapshots, match_field_observations, training_dataset_maps, series_provision_batches,
          match_draft_source_observations, match_quality_assessments IN SHARE ROW EXCLUSIVE MODE`.execute(tx);
      }else{
        await sql`SET TRANSACTION READ ONLY`.execute(tx);
      }
      const preview=()=>previewSeries(tx,inputs.pkg,planSeries);
      const initial=await preview();
      if(initial.status==='already_verified'){
        await verifyCompleted(tx,inputs,initial);
        const side=await inspectReviewedSide(tx,inputs);
        if(!side.present){
          if(mode==='check')return {status:'ready_to_record_side',maps:46,newMaps:0};
          await new MatchContextRepository(tx).append(side.observation);
          assert((await inspectReviewedSide(tx,inputs)).present,'ACL_SIDE_NOT_RECORDED');
          return {status:'side_recorded',maps:46,newMaps:0};
        }
        return {status:'already_verified',maps:46,newMaps:0};
      }
      assert.equal(initial.planSha256,expectedPlan,'ACL_PREVIEW_CHANGED');
      assert.equal(await baselineDigest(tx,inputs.manifest.scope),expectedState,'ACL_BASELINE_CHANGED');
      const before = await overlapState(tx);
      assert.equal(before.baseline,'0518111c9536983d5178c525945d072f35cb04457a2cd111738ee40652c168fa','ACL_EXISTING_MAP_CHANGED');
      if(mode==='check')return {status:'ready_to_import',missingMaps:initial.missingBaseMaps.length};
      await applyBatch(tx,inputs);
      const side=await inspectReviewedSide(tx,inputs);
      if(!side.present)await new MatchContextRepository(tx).append(side.observation);
      assert((await inspectReviewedSide(tx,inputs)).present,'ACL_SIDE_NOT_RECORDED');
      assert.deepEqual((await overlapState(tx)).protected, before.protected, 'ACL_EXISTING_FACTS_CHANGED');
      const finished=await preview();
      await verifyCompleted(tx,inputs,finished);
      return {status:'applied',maps:46,newMaps:36,verifiedOpenDotaMaps:44};
    });
  }finally{await db.destroy();}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    assert(process.argv.length<=3,'Usage: import.mjs [check|apply]');
    console.log(JSON.stringify(await runImport(process.env.DATABASE_URL,process.argv[2]??'check')));
  }catch(error){
    const reason = String(error.message).split('\n')[0];
    const code = /^(ACL_[A-Z0-9_]+|LOCAL_DATABASE_REQUIRED)$/.test(reason) ? reason : (error.code ?? 'ACL_CHECK_FAILED');
    console.error('Импорт ACL остановлен.', code);
    process.exitCode=1;
  }
}
