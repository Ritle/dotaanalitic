import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,sql,readAccountEvidence,resolveIdentity,PlayerHeroRepository} from '../../packages/db/dist/index.js';
import {createProviderRuntime,IngestionService,MatchSchema,HeroesSchema,LeaguesSchema,classifyLeague,
  prepareSharedPlayerMap,replaySharedPlayerMap,SharedPlayerMapRegistry} from '../../packages/ingestion/dist/index.js';
import {exposedIds,readScope} from './backfill-shared-player-history.mjs';
import {sha} from './exposure-ledger-core.mjs';

const limitPlayers=6,limitPerPlayer=3;
const reviewedMapLimit=120;
const fromAt='2026-01-01T00:00:00.000Z',cutoffAt='2026-12-01T00:00:00.000Z';
const auditSha='63008ddfe05adc1a5d724e75673ff4d3f9c98f18bb5c0d76d1f2e09e4338c769';
const reviewSha='a53b6bc7a30d0742211381d2139ea088438adf3ee4a096c871df8620979553a2';
const write=(file,value)=>writeFile(file,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const load=async file=>JSON.parse(await readFile(file));
const numeric=(a,b)=>a.length-b.length || a.localeCompare(b);

export function selectBatch(players,missing,exposed,perPlayer=limitPerPlayer){
  const counted=players.map(p=>({...p,available:p.missing.filter(id=>missing.has(id)&&exposed.has(id))}));
  const selected=counted.filter(p=>p.playerId && p.available.length)
    .sort((a,b)=>a.localMaps-b.localMaps || numeric(a.account,b.account)).slice(0,limitPlayers);
  const ids=new Map();
  for(const p of selected){
    for(const id of [...p.available].sort((a,b)=>numeric(b,a)).slice(0,perPlayer)){
      if(!ids.has(id))ids.set(id,[]);
      ids.get(id).push({name:p.name,account:p.account,playerId:p.playerId,localMaps:p.localMaps});
    }
  }
  return [...ids].map(([id,targets])=>({id,targets}));
}

export function reviewedTargets(audit,review,binding){
  assert(binding?.usable && binding.revision===review.revision && binding.providerTeamId===review.team,'roster_revision_changed');
  const targets=review.players.filter(p=>p.priorSelection).map(p=>{
    const saved=binding.players.find(member=>member.providerPlayerId===p.providerPlayer);
    assert(saved?.identityStatus==='verified' && saved.accountId===p.account,'roster_account_changed');
    const source=audit.players.find(row=>row.selected.account===p.priorSelection);
    assert(source?.documentedAccount?.account===p.account,'missing_audited_account');
    return {name:source.name,selected:source.documentedAccount};
  });
  assert(targets.length && new Set(targets.map(p=>p.selected.account)).size===targets.length);
  return targets;
}

async function plan(db,rows,scope,allReviewed){
  const accounts=rows.map(p=>p.selected.account);
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const evidence=await readAccountEvidence(tx,accounts);
    const stored=(await sql`SELECT id::text id FROM matches WHERE id=ANY(${scope.originallyMissing}::bigint[])`.execute(tx)).rows;
    const local=new Set(stored.map(m=>m.id));
    const missing=new Set(scope.originallyMissing.filter(id=>!local.has(id)));
    const exposure=await exposedIds([...missing]);
    const players=rows.map(p=>({name:p.name,account:p.selected.account,
      playerId:resolveIdentity(evidence,p.selected.account,null).playerId,missing:p.selected.absentMapIds}));
    const counts=(await sql`SELECT p.source_account_id::text account,p.player_id::text player,count(*)::int maps FROM match_players p
      JOIN matches m ON m.id=p.match_id WHERE p.source_account_id=ANY(${accounts}::bigint[]) AND m.is_pro IS TRUE
      AND m.ingest_state='accepted' AND m.detail_status='complete' AND m.started_at>=${fromAt} AND m.started_at<${cutoffAt}
      GROUP BY p.source_account_id,p.player_id`.execute(tx)).rows;
    for(const player of players)player.localMaps=counts.find(p=>p.account===player.account && p.player===player.playerId)?.maps??0;
    return {checkedAt:new Date().toISOString(),reviewSha:scope.reviewSha,
      ...(allReviewed?{allReviewed:true}:{}),missingBefore:missing.size,exposedMissing:exposure.size,
      maps:selectBatch(players,missing,exposure,allReviewed?reviewedMapLimit:limitPerPlayer)};
  });
}

async function cached(dir,name,fetch){
  const file=join(dir,name);
  try{return await load(file);}catch(error){if(error.code!=='ENOENT')throw error;}
  const value=await fetch();
  if(value!==null)await write(file,value);
  return value;
}

async function run(auditPath,scopePath,dir,mode){
  assert(/^\.tools[/\\][a-zA-Z0-9_-]+$/.test(dir),'expected private output directory');
  const auditBytes=await readFile(auditPath);assert.equal(sha(auditBytes),auditSha);
  const audit=JSON.parse(auditBytes);
  const appUrl=new URL(process.env.DATABASE_URL);
  assert(['localhost','127.0.0.1'].includes(appUrl.hostname) && appUrl.pathname==='/dota_analytics');
  await mkdir(dir,{recursive:true});
  const allReviewed=mode==='--reviewed-all';
  const mapLimit=allReviewed?reviewedMapLimit:limitPlayers*limitPerPlayer;
  const runtime=createProviderRuntime(process.env,mapLimit+6);
  const db=runtime.db,registry=new SharedPlayerMapRegistry(createDatabase(process.env.RESEARCH_DATABASE_URL));
  try{
    let rows=audit.players,scope;
    if(mode){
      const bytes=await readFile(scopePath);assert.equal(sha(bytes),reviewSha);
      const review=JSON.parse(bytes);
      const {rows:[current]}=await sql`SELECT binding FROM expected_roster_catalogue_bindings
        WHERE provider_team_id=${review.team} ORDER BY recorded_at DESC,id DESC LIMIT 1`.execute(db);
      rows=reviewedTargets(audit,review,current?.binding);
      const gaps=[...new Set(rows.flatMap(p=>p.selected.absentMapIds))];
      assert(gaps.length<=reviewedMapLimit,'reviewed_scope_too_large');
      scope={mapIds:gaps,originallyMissing:gaps,reviewSha};
    }else scope=await readScope(scopePath);
    const cohort=new Set(scope.originallyMissing),approved=new Map(rows.map(p=>[p.selected.account,p]));
    const batch=await cached(dir,'plan.json',()=>plan(db,rows,scope,allReviewed));
    assert(batch.reviewSha===scope.reviewSha && Boolean(batch.allReviewed)===allReviewed,'output_directory_belongs_to_another_scope');
    const ids=batch.maps.map(m=>m.id),exposed=await exposedIds(ids);
    if(allReviewed && batch.exposedMissing===0 && ids.length===0){
      console.log(JSON.stringify({status:'no_exposed_gaps',remaining:batch.missingBefore}));
      return;
    }
    assert(ids.length && ids.length<=mapLimit && new Set(ids).size===ids.length);
    if(allReviewed)assert.equal(ids.length,batch.exposedMissing,'reviewed_accounts_do_not_cover_all_exposed_gaps');
    const targets=[...new Map(batch.maps.flatMap(m=>m.targets).map(p=>[p.account,p])).values()];
    assert(targets.length && targets.length<=limitPlayers);
    for(const row of batch.maps){
      assert(cohort.has(row.id) && exposed.has(row.id) && row.targets.length);
      for(const p of row.targets)assert(approved.get(p.account)?.selected.absentMapIds.includes(row.id));
    }
    const evidence=await readAccountEvidence(db,targets.map(p=>p.account));
    for(const p of targets)assert(p.playerId && resolveIdentity(evidence,p.account,null).playerId===p.playerId);
    const repository=new PlayerHeroRepository(db),query={fromAt,cutoffAt,patchScope:'all'};
    const before=await cached(dir,'before.json',async()=>Object.fromEntries(await Promise.all(targets.map(async p=>{
      const report=await repository.report(p.playerId,query);
      assert(report && report.status!=='unavailable');
      return [p.account,report.summary.nRaw];
    }))));
    const fromRegistry=await registry.find(ids);
    const reference=async (name,fetch,schema)=>{
      const record=await cached(dir,name,fetch);
      assert.equal(sha(record.rawBody),record.source.payloadSha256);
      return {...record,data:schema.parse(JSON.parse(record.rawBody))};
    };
    const heroes=await reference('heroes.json',()=>runtime.client.getHeroes(),HeroesSchema);
    const leagues=await reference('leagues.json',()=>runtime.client.getLeagues(),LeaguesSchema);
    const outcomes=[];
    for(const row of batch.maps){
      const {id}=row;
      try{
        const map=fromRegistry.get(id)??await cached(dir,id+'.json',async()=>prepareSharedPlayerMap(id,await runtime.client.getMatchSource(id)));
        assert(map,'incomplete_detail');
        const observation=replaySharedPlayerMap(map,id),detail=MatchSchema.parse(map.projection);
        assert(detail.start_time*1000>=Date.parse(fromAt) && (detail.start_time+detail.duration)*1000<Date.parse(cutoffAt),'outside_audit_window');
        assert.equal(classifyLeague(leagues.data.find(l=>l.leagueid===detail.leagueid)?.tier),true,'pro_league_unconfirmed');
        for(const target of row.targets)assert(detail.players.some(p=>p.account_id===target.account),'account_not_in_detail');
        const result=await db.transaction().execute(async tx=>{
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'map:'+id},0))`.execute(tx);
          const {rows:[existing]}=await sql`SELECT synced_at FROM matches WHERE id=${id}`.execute(tx);
          assert(!existing?.synced_at || existing.synced_at.toISOString()<=map.fetchedAt,'newer_local_record');
          const current=await readAccountEvidence(tx,row.targets.map(p=>p.account));
          for(const p of row.targets)assert.equal(resolveIdentity(current,p.account,null).playerId,p.playerId,'identity_changed');
          const importer=new IngestionService(tx,{getHeroes:()=>heroes,getLeagues:()=>leagues,getMatchSource:()=>observation});
          const first=await importer.ingest(id);
          assert.equal(first.status,'accepted','map_import_incomplete');
          assert.deepEqual(await importer.ingest(id),{...first,duplicate:true});
          return first;
        });
        if(!fromRegistry.has(id))await registry.publish(map);
        outcomes.push({id,status:'accepted',originalSha256:map.originalSha256,fetchedAt:map.fetchedAt,duplicate:result.duplicate,
          origin:fromRegistry.has(id)?'registry':'opendota'});
      }catch(error){
        const code=error.code&&error.code!=='ERR_ASSERTION'?error.code:error.message.split('\n')[0];
        outcomes.push({id,status:'failed',code,...(Number.isFinite(error.retryAfterMs)?{retryAfterMs:error.retryAfterMs}:{})});
        if(['source_rate_limited','request_budget_exhausted'].includes(code))break;
      }
    }
    const accepted=outcomes.filter(m=>m.status==='accepted'),after=await registry.find(accepted.map(m=>m.id));
    for(const row of accepted)assert.equal(after.get(row.id)?.originalSha256,row.originalSha256,'registry_verification_failed');
    const product=[];
    for(const p of targets){
      const report=await repository.report(p.playerId,query),visible=new Set(report.maps.map(m=>m.matchId));
      const expected=accepted.filter(m=>batch.maps.find(b=>b.id===m.id).targets.some(t=>t.account===p.account));
      assert(expected.every(m=>visible.has(m.id)),'product_coverage_verification_failed');
      product.push({name:p.name,account:p.account,before:before[p.account],after:report.summary.nRaw,batchMaps:expected.length});
    }
    const {rows:[{remaining}]}=await sql`SELECT count(*)::int AS remaining FROM unnest(${scope.mapIds}::bigint[]) AS ids(id)
      WHERE NOT EXISTS(SELECT 1 FROM matches m WHERE m.id=ids.id AND m.is_pro IS TRUE AND m.ingest_state='accepted'
        AND m.detail_status='complete')`.execute(db);
    const report={format:'dl30-player-history-live-backfill-v1',checkedAt:new Date().toISOString(),auditSha,reviewSha:scope.reviewSha,
      ...(allReviewed?{allReviewed:true,exposedMissingBefore:batch.exposedMissing}:{}),scope:scope.mapIds.length,
      planSha256:sha(await readFile(join(dir,'plan.json'))),selected:ids.length,requestStats:runtime.client.requestStats,
      missingBefore:batch.missingBefore,remaining,verifiedInRegistry:after.size,product,outcomes};
    await write(join(dir,'report-'+Date.now()+'.json'),report);
    console.log(JSON.stringify({...report,outcomes:outcomes.map(m=>[m.id,m.status,m.origin??m.code])}));
  }finally{await registry.close();await runtime.close();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  assert(process.argv.length===5 || (process.argv.length===6 && ['--reviewed','--reviewed-all'].includes(process.argv[5])),
    'expected AUDIT.json SCOPE_OR_OWNER_REVIEW.json .tools/OUTPUT [--reviewed|--reviewed-all]');
  await run(...process.argv.slice(2));
}
