import assert from 'node:assert/strict';
import {readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {IngestionService,MatchSchema,parseSource,replaySharedPlayerMap,SharedPlayerMapRegistry} from '../../packages/ingestion/dist/index.js';
import {archiveAgrees,exposedIds,readScope} from './backfill-shared-player-history.mjs';
import {sha} from './exposure-ledger-core.mjs';

const [mode,scopeFile,pilotFile,output]=process.argv.slice(2);
assert(process.argv.length===6 && ['check','apply'].includes(mode),'expected check|apply SCOPE PILOT NEW_REPORT');
const scope=await readScope(scopeFile),pilotBytes=await readFile(pilotFile);
assert.equal(sha(pilotBytes),'33403b8a97689af19b58b6c6fb48679c03142a937592148cb7061a864a0cbee1');
const pilot=JSON.parse(pilotBytes),completed=new Set(pilot.maps.map(m=>m.id));
const gaps=new Set(scope.originallyMissing.filter(id=>!completed.has(id))),cohort=new Set(scope.mapIds),exposed=await exposedIds(scope.mapIds);
const candidates=new Map(),records=new Map(),conflicts=new Set(),pendingExposure=new Set(),excluded=[];
// These source collectors retained original bytes or digests of their projections.
const folders=(await readdir('.tools')).filter(n=>/^bo3-details-\d+$/.test(n)).concat([
  'bo3-premier-details-v1','dl30-id-receipts','dl30-three-receipts','dl30-four-receipts','dl30-fifteen-receipts',
  's304-history-details-r1','s304-history-continuation-r1','s304-history-quota-resume-r1','bo3-provider-watch-1816499'
]);
function collect(id,map,path,archiveSha256){
  try{replaySharedPlayerMap(map,id);}catch(error){excluded.push({id,path,reason:error.message.split('\n')[0]});return;}
  if(!candidates.has(id))candidates.set(id,[]);
  candidates.get(id).push({map,path,archiveSha256});
}
// Some accepted local rows were imported from projections. The sealed collection
// report carries the original-response digest which the local replay receipt lacks.
const historyReport='.tools/s304-history-quota-resume-r1/report.json';
const historyBytes=await readFile(historyReport).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
if(historyBytes){
  const archiveSha256=sha(historyBytes);
  assert.equal(archiveSha256,'401b38e6b5abc01593e44c8e80f3fdc5d1a2316933f3aa5e59888cffb4c47608');
  for(const row of JSON.parse(historyBytes).rows){
    const id=row.matchId,receipt=row.receipt;
    if(!cohort.has(id) || completed.has(id) || row.status!=='observed' || !receipt?.projection)continue;
    if(!exposed.has(id)){pendingExposure.add(id);continue;}
    assert.equal(receipt.source.endpoint,'/matches/'+id);
    assert.equal(receipt.source.provider,'opendota');assert.equal(receipt.source.knownAt,null);
    assert.deepEqual(receipt.sourceIssues,[]);
    assert.equal(sha(JSON.stringify(receipt.projection)),receipt.projectionSha256);
    collect(id,{format:'shared-player-map-v1',matchId:id,fetchedAt:receipt.source.fetchedAt,
      originalSha256:receipt.source.payloadSha256,projection:receipt.projection},historyReport,archiveSha256);
  }
}
const journal='.tools/bo3-journal-spirit-froglings-opendota.json';
const journalFile=await readFile(journal).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
for(const observation of journalFile?JSON.parse(journalFile):[]){
  const id=observation.source.endpoint.match(/^\/matches\/(\d+)$/)?.[1];
  if(!gaps.has(id))continue;
  if(!exposed.has(id)){pendingExposure.add(id);continue;}
  const {match,projection,source}=parseSource({source:observation.source,rawBody:observation.body},id);
  assert(match);
  collect(id,{format:'shared-player-map-v1',matchId:id,fetchedAt:source.fetchedAt,
    originalSha256:source.payloadSha256,projection},journal,sha(journalFile));
}
for(const dir of folders){
  const entries=await readdir(join('.tools',dir)).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
  for(const name of entries.sort()){
    const id=name.match(/^(?:match-|map-|\d+-odDetail-)?(\d{10})\.json$/)?.[1];
    if(!id || !gaps.has(id))continue;
    if(!exposed.has(id)){pendingExposure.add(id);continue;}
    const path=join('.tools',dir,name),file=await readFile(path),doc=JSON.parse(file);
    let source,projection;
    if(dir==='bo3-provider-watch-1816499'){
      if(doc.status!==200)continue;
      assert(doc.route==='odDetail' && String(doc.target)===id && doc.url==='https://api.opendota.com/api/matches/'+id);
      assert.match(doc.sha256,/^[a-f0-9]{64}$/);
      const rawBody=await readFile(join('.tools',dir,doc.sha256+'.body'),'utf8');
      source={provider:'opendota',endpoint:'/matches/'+id,adapterVersion:'archived-opendota-http-v1',
        fetchedAt:doc.at,knownAt:null,payloadSha256:doc.sha256};
      const parsed=parseSource({rawBody,source},id);
      if(!parsed.match){excluded.push({id,path,reason:'invalid_provider_detail'});continue;}
      projection=parsed.projection;
    }else if(doc.rows && doc.source?.rawSha256){
      assert.equal(doc.source.url,'https://api.opendota.com/api/matches/'+id);
      source={provider:'opendota',endpoint:'/matches/'+id,adapterVersion:'archived-opendota-http-v1',
        fetchedAt:doc.source.fetchedAt,knownAt:null,payloadSha256:doc.source.rawSha256};
      const parsed=parseSource({rawBody:JSON.stringify(doc.rows),source},id);
      assert(parsed.match);
      projection=parsed.projection;
    }else if(Array.isArray(doc) || doc.data){
      const detail=Array.isArray(doc)?doc[0]:doc;
      if(Array.isArray(doc))assert.equal(doc.length,1);
      source=detail.source;
      const parsed=parseSource({source,rawBody:detail.body??JSON.stringify(detail.data)},id);
      assert(parsed.match);
      projection=parsed.projection;
    }else{
      const receipt=doc.receipt??doc;
      if(!receipt.projection)continue;
      source=receipt.source;
      projection=receipt.projection;
      assert.equal(sha(JSON.stringify(projection)),receipt.projectionSha256);
    }
    assert(source.provider==='opendota' && source.endpoint==='/matches/'+id && source.knownAt===null);
    const map={format:'shared-player-map-v1',matchId:id,fetchedAt:source.fetchedAt,
      originalSha256:source.payloadSha256,projection};
    collect(id,map,path,sha(file));
  }
}
for(const [id,versions] of candidates){
  versions.sort((a,b)=>b.map.fetchedAt.localeCompare(a.map.fetchedAt));
  const latest=versions[0],detail=MatchSchema.parse(latest.map.projection);
  if(versions.every(v=>archiveAgrees(MatchSchema.parse(v.map.projection),detail)))records.set(id,latest);
  else conflicts.add(id);
}
assert(['localhost','127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname));
const db=createDatabase(process.env.DATABASE_URL),registry=new SharedPlayerMapRegistry(createDatabase(process.env.RESEARCH_DATABASE_URL));
const rollback=new Error('offline_check_complete');
const report={format:'dl30-archived-player-map-recovery-v1',mode,checkedAt:new Date().toISOString(),
  pendingExposure:[...pendingExposure].sort(),conflicts:[...conflicts].sort(),excluded,added:[],existing:[],published:[],maps:[]};
try{
  const prior=await registry.find([...records.keys()]);
  const provider={getHeroes:()=>pilot.heroes,getLeagues:()=>pilot.leagues,
    getMatchSource:id=>replaySharedPlayerMap(records.get(id).map,id)};
  try{
    await db.transaction().setIsolationLevel('serializable').execute(async tx=>{
      const importer=new IngestionService(tx,provider);
      for(const [id,{map,path,archiveSha256}] of records){
        const detail=MatchSchema.parse(map.projection);
        if(prior.has(id))assert.deepEqual(MatchSchema.parse(prior.get(id).projection),detail,'remote_map_disagrees_'+id);
        const {rows}=await sql`SELECT id FROM matches WHERE id=${id} FOR UPDATE`.execute(tx);
        if(!rows.length){
          const first=await importer.ingest(id);assert.equal(first.status,'accepted','import_failed_'+id);
          assert.deepEqual(await importer.ingest(id),{...first,duplicate:true});
          report.added.push(id);
        }else report.existing.push(id);
        const {rows:[actual]}=await sql`SELECT m.is_pro,m.ingest_state,m.started_at,m.duration_seconds,m.radiant_win,
            m.radiant_score,m.dire_score,l.opendota_league_id::text league,a.opendota_team_id::text radiant,b.opendota_team_id::text dire
          FROM matches m LEFT JOIN leagues l ON l.id=m.league_id LEFT JOIN teams a ON a.id=m.radiant_team_id
          LEFT JOIN teams b ON b.id=m.dire_team_id WHERE m.id=${id}`.execute(tx);
        assert.deepEqual([actual.is_pro,actual.ingest_state,actual.started_at.getTime(),actual.duration_seconds,
          actual.radiant_win,actual.league,actual.radiant,actual.dire,actual.radiant_score,actual.dire_score],
        [true,'accepted',detail.start_time*1000,detail.duration,detail.radiant_win,detail.leagueid,
          detail.radiant_team_id??null,detail.dire_team_id??null,detail.radiant_score??null,detail.dire_score??null]);
        const slots=(await sql`SELECT player_slot,source_account_id,hero_id,player_id,kills,deaths,assists,gpm,xpm FROM match_players
          WHERE match_id=${id} ORDER BY player_slot`.execute(tx)).rows;
        assert.deepEqual(slots.map(p=>[p.player_slot,p.source_account_id,p.hero_id,p.kills,p.deaths,p.assists,p.gpm,p.xpm]),[...detail.players]
          .sort((a,b)=>a.player_slot-b.player_slot).map(p=>[p.player_slot,p.account_id,p.hero_id,p.kills??null,p.deaths??null,p.assists??null,p.gold_per_min??null,p.xp_per_min??null]));
        const draft=await sql`SELECT 1 FROM match_draft_source_observations WHERE match_id=${id}
          AND coalesce(raw_picks_bans,'null'::jsonb)=${JSON.stringify(map.projection.picks_bans??null)}::jsonb LIMIT 1`.execute(tx);
        assert.equal(draft.rows.length,1,'draft_conflict_'+id);
        report.maps.push({id,path,archiveSha256,originalSha256:map.originalSha256,fetchedAt:map.fetchedAt,
          canonicalPlayers:slots.filter(p=>p.player_id!==null).length});
      }
      if(mode==='check')throw rollback;
    });
  }catch(error){if(error!==rollback)throw error;}
  if(mode==='apply'){
    for(const [id,{map}] of records)if(!prior.has(id)){await registry.publish(map);report.published.push(id);}
    const after=await registry.find([...records.keys()]);
    for(const [id,{map}] of records)assert.deepEqual(MatchSchema.parse(after.get(id).projection),MatchSchema.parse(map.projection));
  }
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({mode,accepted:records.size,added:report.added.length,existing:report.existing.length,
    published:report.published.length,conflicts:conflicts.size,pendingExposure:pendingExposure.size,
    excludedExamples:excluded.slice(0,2)}));
}finally{await db.destroy();await registry.close();}
