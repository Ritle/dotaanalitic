import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {basename} from 'node:path';
import {auditPlayoffCommitments} from './audit-dl30-playoff-commitments.mjs';
import {createDatabase,sql,MatchContextRepository} from '../../packages/db/dist/index.js';
import {IngestionService,OpenDotaClient,PostgresProviderBudget,parseSource} from '../../packages/ingestion/dist/index.js';
import {JournalResultService} from '../../apps/api/dist/modules/scenarios/journal-result-service.js';
import {readFirstMapAnchors,seriesResultsInSnapshot} from '../../apps/api/dist/modules/scenarios/series-journal-result.js';
import {selectBo3InSnapshot} from '../../apps/api/dist/modules/scenarios/bo3-series-evidence.js';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import ids from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};
import {buildValveIndex} from './dl30-valve-results.mjs';
import {verifyOrderReceipts,receiptOrderPolicy} from './dl30-receipt-order.mjs';
import {sha} from './research-inputs.mjs';
import {discoverPlayoffNode,discoverUnbracketedSeries,monitorDiscoveryScope,readBindingScope,savePlayoffBinding} from './dl30-playoff-bracket-binding.mjs';

async function selection(tx,owner,meeting,played){
  const anchors=await readFirstMapAnchors(tx,owner,meeting);
  if(anchors.length>1 || (anchors.length && !anchors[0].compatible))return {status:'unresolved',reason:'BINDING_CONFLICT'};
  return selectBo3InSnapshot(tx,owner,meeting,played,anchors[0]);
}

const pending=(slot,reason)=>({slot,status:'pending',reason});

// Call with the registered fixture and provider clients. External reads finish before the map transaction.
export async function collectPlayoffEvidence(db,slot,{resultService,readIndex,openDota,syntheticOnly=false}){
  assert(policy.slots.includes(slot),'outside registered BO3 slots');
  const {rows:[clock]}=await sql`SELECT current_database() AS name,now()>=${policy.captureEndsBefore}::timestamptz AS closed`.execute(db);
  if(syntheticOnly)assert.match(clock.name,/^codex_ingest_[a-f0-9]{12}$/,'disposable test database required');
  else if(!clock.closed)return {slot,status:'window_open',collectAfter:policy.captureEndsBefore};
  const obs=await resultService.refreshSeries(slot);
  if(!obs)return pending(slot,'PROVIDER_RECEIPT_MISSING');
  const m=obs.data;
  if(String(m.id)!==slot||String(m.serie_id)!==policy.edition||String(m.tournament_id)!==policy.stage||
    String(m.league_id)!=='4125'||m.number_of_games!==3)return pending(slot,'FIXTURE_SCOPE_CHANGED');
  const sides=Array.isArray(m.opponents)?m.opponents.map(o=>String(o?.opponent?.id)):[];
  const meeting={providerMatchId:slot,leagueId:'4125',editionId:policy.edition,tournamentId:policy.stage,
    teamA:{providerTeamId:sides[0]},teamB:{providerTeamId:sides[1]}};
  return collectSeriesMapEvidence(db,meeting,obs,{openDota,readIndex},true);
}

async function nativeScope(tx,selected,sides){
  const {rows:[row]}=await sql`SELECT l.opendota_league_id::text AS league,a.opendota_team_id::text AS a,b.opendota_team_id::text AS b
    FROM leagues l JOIN teams a ON a.id=${selected.teamAId} JOIN teams b ON b.id=${selected.teamBId}
    WHERE l.id=${selected.leagueId}`.execute(tx);
  if(!row?.league || !row.a || !row.b || row.a===row.b)return null;
  return {league:row.league,teams:{[sides[0]]:row.a,[sides[1]]:row.b}};
}

export async function collectBoundSeriesEvidence(db,meeting,obs,clients){
  assert(!policy.slots.includes(meeting.providerMatchId),'registered playoff fixture');
  return collectSeriesMapEvidence(db,meeting,obs,clients,false);
}

async function collectSeriesMapEvidence(db,meeting,obs,{openDota,readIndex,readValveMap,readLeagueClocks},registered){
  const slot=meeting.providerMatchId,m=obs.data,sides=[meeting.teamA.providerTeamId,meeting.teamB.providerTeamId];
  if(String(m.id)!==slot || String(m.league_id)!==meeting.leagueId || String(m.serie_id)!==meeting.editionId ||
    String(m.tournament_id)!==meeting.tournamentId || m.number_of_games!==3)return pending(slot,'FIXTURE_SCOPE_CHANGED');
  const played=checkPandaSeriesResult(m,{id:slot,teamA:sides[0],teamB:sides[1]},obs.source.fetchedAt);
  if(played.status!=='verified_provider_result')return pending(slot,played.reason);
  const {rows:owners}=await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner' LIMIT 2`.execute(db);
  assert.equal(owners.length,1,'expected one active owner');
  const owner=owners[0].id;
  const selected=await db.transaction().setIsolationLevel('repeatable read').execute(tx=>selection(tx,owner,meeting,played));
  const discover=selected.status!=='selected';
  if(discover && !['SCOPE_MAPPING_MISSING','SEARCH_INCOMPLETE'].includes(selected.reason))return pending(slot,selected.reason);
  const resolveScope=(tx,selection)=>discover?monitorDiscoveryScope(tx,owner,meeting):nativeScope(tx,selection,sides);
  const scope=registered?ids:await db.transaction().setIsolationLevel('repeatable read').execute(tx=>resolveScope(tx,selected));
  if(scope?.reason)return pending(slot,scope.reason);
  if(!scope)return pending(slot,'SCOPE_MAPPING_MISSING');
  let index;
  try{index=await readIndex(scope.league);}
  catch(error){if(error.code==='ENOENT')return pending(slot,'VALVE_ARCHIVE_INCOMPLETE');throw error;}
  const games=played.providerGameIds.map(id=>m.games.find(g=>String(g.id)===id));
  const useProtocols=!registered && !!readValveMap && Array.isArray(index.unbracketed) && !index.nodes.length;
  let candidate=selected,clocks;
  if(discover && useProtocols && readLeagueClocks){
    clocks=await readLeagueClocks(scope.league);
    candidate=discoverUnbracketedSeries(index.unbracketed,sides.map(t=>scope.teams[t]),games[0],clocks,scope.league);
  }else if(discover)candidate=discoverPlayoffNode(index,sides,games[0],scope);
  if(candidate.reason)return pending(slot,candidate.reason);
  const seriesId=discover?candidate.node.seriesId:selected.seriesId;
  const nodes=(useProtocols?index.unbracketed:index.nodes).filter(n=>n.seriesId===seriesId);
  const node=nodes.length===1?{...nodes[0]}:null;
  if(!index.graph || !node?.complete || !(Date.parse(index.graph.fetchedAt)>=Date.parse(played.endedAt)) ||
    !sides.every(t=>node.teams.includes(scope.teams[t])) || node.matches.length!==played.providerGameIds.length ||
    (selected.firstMapId && selected.firstMapId!==node.matches[0].id))return pending(slot,'NATIVE_MEMBERSHIP_UNVERIFIED');
  if(useProtocols){
    const protocols=[];
    for(const [i,entry] of node.matches.entries()){
      const map=await readValveMap(scope.league,entry.id);
      if(!map || map.id!==entry.id || map.position!==i+1 || !node.teams.every(t=>map.teams.includes(t)) ||
        (!i && node.start!==map.start) || Date.parse(map.start)+map.duration*1000>Date.parse(index.graph.fetchedAt))
        return pending(slot,'NATIVE_MAP_CONFLICT');
      if(i===0 && clocks && (candidate.opening.duration!==map.duration || candidate.opening.radiant!==map.teams[0] ||
        candidate.opening.dire!==map.teams[1]))return pending(slot,'NATIVE_MAP_CONFLICT');
      protocols.push(map);
    }
    node.matches=protocols;
  }
  const orderAdapter=useProtocols?'bo3-monitor-protocol-order-v1':registered?'dl30-playoff-order-v1':'bo3-monitor-order-v1';

  if(registered && discover){
    const binding=await db.transaction().setIsolationLevel('repeatable read').execute(tx=>readBindingScope(tx,owner,meeting));
    if(binding.reason)return pending(slot,binding.reason);
  }
  const observations=new Map(),receipts=[];
  for(const entry of node.matches){
    const detail=await openDota.getMatchSource(entry.id);
    const {match}=parseSource(detail,entry.id);
    if(!match || match.leagueid!==scope.league || (match.series_id!=null && match.series_id!==seriesId) ||
      (match.series_type!=null && match.series_type!==1) || typeof match.radiant_win!=='boolean' ||
      !Number.isSafeInteger(match.start_time) || match.start_time<=0 || match.start_time>253402300799)
      return pending(slot,'NATIVE_MAP_CONFLICT');
    if(useProtocols && (match.series_id!==seriesId || entry.start!==new Date(match.start_time*1000).toISOString() ||
      entry.teams[0]!==match.radiant_team_id || entry.teams[1]!==match.dire_team_id))return pending(slot,'NATIVE_MAP_CONFLICT');
    if(clocks && entry===node.matches[0]){
      const accounts=new Map(match.players?.map(p=>[p.player_slot,p.account_id]));
      if(match.players?.length!==10 || accounts.size!==10 || !entry.players.every(p=>accounts.get(p.playerSlot)===p.accountId))
        return pending(slot,'FIRST_MAP_ACCOUNTS_CONFLICT');
    }
    observations.set(entry.id,detail);
    receipts.push({provider:'opendota',league:match.leagueid,id:entry.id,teams:[match.radiant_team_id,match.dire_team_id],
      winner:match.radiant_win?match.radiant_team_id:match.dire_team_id,duration:match.duration,
      start:new Date(match.start_time*1000).toISOString(),fetchedAt:detail.source.fetchedAt,sha256:detail.source.payloadSha256});
  }
  const order=verifyOrderReceipts(node,games,{policy:receiptOrderPolicy,receipts},scope);
  if(order!=='matched')return pending(slot,order);
  const heroes=await openDota.getHeroes(),leagues=await openDota.getLeagues();
  const writeReason=await db.transaction().setIsolationLevel('serializable').execute(async tx=>{
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'playoff-evidence:'+seriesId},0))`.execute(tx);
    const latest=await selection(tx,owner,meeting,played);
    if(selected.status==='selected' && latest.status!=='selected')return latest.reason;
    if(!registered && JSON.stringify(latest)!==JSON.stringify(selected))return 'BINDING_EVIDENCE_CHANGED';
    assert.deepEqual(latest,selected,'series binding changed during collection');
    if(!registered && JSON.stringify(scope)!==JSON.stringify(await resolveScope(tx,latest)))return 'SCOPE_MAPPING_CHANGED';
    const {rows:[current]}=await sql`SELECT observation_sha256 FROM journal_provider_result_receipts
      WHERE provider_match_id=${slot}::bigint ORDER BY id DESC LIMIT 1`.execute(tx);
    if(current?.observation_sha256!==sha(JSON.stringify(obs)))return 'BINDING_EVIDENCE_CHANGED';
    const binding=discover?await savePlayoffBinding(tx,owner,meeting,played,node,index.graph,obs.source,receipts,scope,
      registered?'valve:dl30-playoff-v1/':'valve:bo3-monitor-v1/',clocks):selected;
    const {rows:series}=await sql`SELECT id FROM series WHERE provider='opendota' AND provider_series_id=${node.seriesId}
      AND best_of=3 AND league_id=${binding.leagueId}::bigint AND least(team_a_id,team_b_id)=least(${binding.teamAId}::bigint,${binding.teamBId}::bigint)
      AND greatest(team_a_id,team_b_id)=greatest(${binding.teamAId}::bigint,${binding.teamBId}::bigint) FOR UPDATE`.execute(tx);
    assert.equal(series.length,1,'canonical series unavailable');
    const importer=new IngestionService(tx,{getMatchSource:async id=>observations.get(id),getHeroes:async()=>heroes,getLeagues:async()=>leagues});
    const context=new MatchContextRepository(tx);
    for(const [i,map] of node.matches.entries()){
      const saved=await importer.ingest(map.id);
      assert(['accepted','partial'].includes(saved.status),'map import conflict');
      const {rows:[row]}=await sql`SELECT series_id,map_number FROM matches WHERE id=${map.id} FOR UPDATE`.execute(tx);
      assert(row && (row.series_id===null||row.series_id===series[0].id) && (row.map_number===null||row.map_number===i+1),'canonical map conflict');
      const {rows:disputed}=await sql`SELECT 1 FROM match_field_observations WHERE match_id=${map.id}
        AND field_name IN ('series_id','context.series_id','context.map_number')
        AND (review_state='conflict' OR (review_state='accepted' AND value<>'null'::jsonb AND value #>> '{}' <>
        CASE field_name WHEN 'series_id' THEN ${node.seriesId}::text WHEN 'context.series_id' THEN ${series[0].id}::text ELSE ${String(i+1)} END)) LIMIT 1`.execute(tx);
      assert(!disputed.length,'conflicting map evidence');
      if(row.series_id===null||row.map_number===null)await sql`UPDATE matches SET series_id=${series[0].id},map_number=${i+1} WHERE id=${map.id}`.execute(tx);
      const graphRef='sha256:'+index.graph.sha256;
      await context.append({matchId:map.id,fact:{field:'series_id',value:series[0].id},eventAt:null,knownAt:null,
        fetchedAt:index.graph.fetchedAt,availability:'retrospective_fact',earliestStage:'post_match',
        provider:'valve',providerRecordId:node.seriesId,evidenceRef:graphRef,
        adapterVersion:useProtocols?'valve-league-series-list-v1':'valve-league-bracket-v1',reviewState:'accepted'});
      const hashes=[obs.source.payloadSha256,index.graph.sha256,receipts[i].sha256];
      const observedAt=[obs.source.fetchedAt,index.graph.fetchedAt,receipts[i].fetchedAt];
      if(i===0 && clocks){
        hashes.push(clocks.sha256);
        observedAt.push(clocks.fetchedAt);
        await context.append({matchId:map.id,fact:{field:'map_number',value:1},eventAt:null,knownAt:null,
          fetchedAt:clocks.fetchedAt,availability:'retrospective_fact',earliestStage:'post_match',
          provider:'opendota',providerRecordId:scope.league,evidenceRef:'sha256:'+clocks.sha256,
          adapterVersion:'bo3-opening-clock-list-v1',reviewState:'accepted'});
      }
      if(useProtocols){
        hashes.push(map.sha256);
        observedAt.push(map.fetchedAt);
        await context.append({matchId:map.id,fact:{field:'map_number',value:i+1},eventAt:null,knownAt:null,
          fetchedAt:map.fetchedAt,availability:'retrospective_fact',earliestStage:'post_match',provider:'valve',
          providerRecordId:map.id,evidenceRef:'sha256:'+map.sha256,adapterVersion:'valve-map-protocol-v1',reviewState:'accepted'});
      }
      const evidenceRef='sha256:'+sha(JSON.stringify(hashes));
      const {rows:priorOrder}=await sql`SELECT 1 FROM match_field_observations WHERE match_id=${map.id}
        AND field_name='context.map_number' AND value=to_jsonb(${i+1}::int) AND review_state='accepted'
        AND adapter_version=${orderAdapter} AND provider_record_id=${String(games[i].id)} AND evidence_ref=${evidenceRef} LIMIT 1`.execute(tx);
      if(!priorOrder.length)await context.append({matchId:map.id,fact:{field:'map_number',value:i+1},eventAt:null,knownAt:null,
        fetchedAt:new Date(Math.max(...observedAt.map(Date.parse))).toISOString(),
        availability:'retrospective_fact',earliestStage:'post_match',provider:'pandascore-opendota-valve',
        providerRecordId:String(games[i].id),evidenceRef,adapterVersion:orderAdapter,reviewState:'accepted'});
      const {rows:[{proof}]}=await sql`SELECT verify_training_outcome(${map.id}::bigint,date_trunc('milliseconds',clock_timestamp()),'radiant') AS proof`.execute(tx);
      assert(proof.status==='verified' && proof.outcomeReceiptId===saved.receiptId,'map outcome unverified');
    }
    const {rows:[total]}=await sql`SELECT count(*)::int AS n FROM matches WHERE series_id=${series[0].id}`.execute(tx);
    assert.equal(total.n,node.matches.length,'unexpected map in the canonical series');
  }).catch(error=>{
    if(!registered && error.code==='ERR_ASSERTION' && ['canonical map conflict','conflicting map evidence',
      'map import conflict','map outcome unverified','unexpected map in the canonical series'].includes(error.message))return 'NATIVE_MAP_CONFLICT';
    if(['SCOPE_MAPPING_MISSING','TEAM_MAPPING_MISSING','TEAM_MAPPING_CONFLICT','NATIVE_SERIES_CONFLICT','PAIR_REVIEW_CONFLICT',
      'FIRST_MAP_BINDING_CONFLICT','SERIES_BINDING_CONFLICT','BINDING_EVIDENCE_CHANGED'].includes(error.message))return error.message;
    throw error;
  });
  if(writeReason)return pending(slot,writeReason);
  // The reader compares evidence.recorded_at with its snapshot clock, which must follow the write commit.
  const proofs=await db.transaction().setIsolationLevel('repeatable read').execute(tx=>seriesResultsInSnapshot(tx,owner,[meeting]));
  const proof=proofs.get(slot);
  if(proof?.state!=='verified' || proof.seriesId!==node.seriesId)return pending(slot,proof?.reason??'SERIES_UNVERIFIED');
  assert.deepEqual(proof.maps.map(map=>map.matchId),node.matches.map(map=>map.id));
  return {slot,status:'delivered',seriesId:node.seriesId,maps:proof.maps};
}

async function main(){
  const [slot,directory,...extra]=process.argv.slice(2);
  assert(policy.slots.includes(slot)&&directory&&!extra.length,'usage: collect-dl30-playoff-result.mjs SLOT VALVE_RECEIPT_DIRECTORY');
  assert(process.env.DATABASE_URL);
  const db=createDatabase(process.env.DATABASE_URL);
  try{
    const rpm=Number(process.env.OPENDOTA_RPM_BUDGET??45);
    const budget=new PostgresProviderBudget(db,{rpm,daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
    const collected=await collectPlayoffEvidence(db,slot,{readIndex:()=>buildValveIndex(directory),
      openDota:new OpenDotaClient({attempts:1,maxRequests:5,requestsPerMinute:rpm,apiKey:process.env.OPENDOTA_API_KEY},{budget}),
      resultService:new JournalResultService(db,process.env.PANDASCORE_API_TOKEN)});
    if(collected.status==='delivered' && basename(process.cwd())==='dl30-bo3-frozen-11f9c1ef'){
      const {h2Enrollment}=await auditPlayoffCommitments(['--results']);
      return {...collected,h2Enrollment};
    }
    return collected;
  }finally{await db.destroy();}
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url){
  main().then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e.message);process.exitCode=1;});
}
