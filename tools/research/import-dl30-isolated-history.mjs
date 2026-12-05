import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {createProviderRuntime,IngestionService,SharedPlayerMapRegistry,replaySharedPlayerMap,
  parseSource,classifyLeague} from '../../packages/ingestion/dist/index.js';
import {projectInventory,syncInventory} from './sync-dl30-map-inventory.mjs';
import scope from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};

const [indexPath,reportPath]=process.argv.slice(2);
const index=JSON.parse(await readFile(indexPath,'utf8'));
const ids=[...new Set(projectInventory(index).map(row=>row.map))];
const teams=new Map(index.nodes.filter(n=>n.complete).flatMap(n=>n.matches.map(m=>[m.id,n.teams])));
const appUrl=new URL(process.env.DATABASE_URL);
assert(['localhost','127.0.0.1'].includes(appUrl.hostname) && appUrl.pathname==='/dota_analytics');
const isolatedUrl=new URL(appUrl);
const database='dota_dl30_descriptive_isolated';
isolatedUrl.pathname='/'+database;
const runtime=createProviderRuntime(process.env,200),isolated=createDatabase(isolatedUrl.href);
const registry=new SharedPlayerMapRegistry(createDatabase(process.env.RESEARCH_DATABASE_URL));
try{
  await syncInventory(runtime.db,index);
  const exists=await sql`SELECT 1 FROM pg_database WHERE datname=${database}`.execute(runtime.db);
  if(!exists.rows.length)await sql`CREATE DATABASE ${sql.id(database)} TEMPLATE template0`.execute(runtime.db);
  execFileSync(process.execPath,['scripts/migrate.mjs'],{env:{...process.env,DATABASE_URL:isolatedUrl.href},stdio:'pipe'});
  const completeProtocols=mapIds=>sql`SELECT m.id FROM matches m WHERE m.id=ANY(${mapIds}::bigint[])
    AND m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND m.radiant_win IS NOT NULL AND m.duration_seconds>0
    AND (SELECT count(DISTINCT source_account_id) FROM match_players WHERE match_id=m.id)=10`;
  const local=(await completeProtocols(ids).execute(runtime.db)).rows;
  const absent=ids.filter(id=>!local.some(m=>m.id===id));
  const loaded=(await completeProtocols(absent).execute(isolated)).rows;
  const pending=absent.filter(id=>!loaded.some(m=>m.id===id));
  const rows=loaded.map(m=>({id:m.id,status:'already_imported'}));
  const shared=await registry.find(pending);
  let heroes,leagues,stop;
  for(const id of pending){
    if(stop){rows.push({id,status:'deferred',reason:stop});continue;}
    try{
      const source=shared.has(id)?'shared_registry':'opendota';
      const observation=shared.has(id)?replaySharedPlayerMap(shared.get(id),id):await runtime.client.getMatchSource(id);
      const {match}=parseSource(observation,id);
      assert(match && match.leagueid===scope.league && match.radiant_team_id!==match.dire_team_id &&
        teams.get(id).every(t=>[match.radiant_team_id,match.dire_team_id].includes(t)),'map_scope_mismatch');
      leagues??=await runtime.client.getLeagues();
      assert.equal(classifyLeague(leagues.data.find(l=>l.leagueid===match.leagueid)?.tier),true,'unknown_pro_league');
      heroes??=await runtime.client.getHeroes();
      const importer=new IngestionService(isolated,{getMatchSource:()=>observation,getHeroes:()=>heroes,getLeagues:()=>leagues});
      const result=await importer.ingest(id,{queueReplayPatch:true});
      rows.push({id,status:result.status,source});
    }catch(error){
      const reason=error.code==='ERR_ASSERTION'?error.message.split('\n')[0]:error.code??'import_error';
      rows.push({id,status:'failed',reason});
      if(['source_rate_limited','request_budget_exhausted'].includes(reason))stop=reason;
    }
  }
  // Only release the existence of a verified ten-account protocol to the application.
  const {rows:receipts}=await sql`SELECT m.id,r.payload_sha256 AS digest FROM matches m
    JOIN LATERAL (SELECT payload_sha256 FROM provider_ingest_receipts
      WHERE provider_match_id=m.id::text AND status='accepted' ORDER BY id DESC LIMIT 1) r ON true
    WHERE m.id=ANY(${absent}::bigint[]) AND m.is_pro IS TRUE AND m.ingest_state='accepted'
    AND (SELECT count(DISTINCT source_account_id) FROM match_players WHERE match_id=m.id)=10`.execute(isolated);
  await sql`INSERT INTO tournament_map_protocol_receipts(match_id,source_sha256)
    SELECT id,digest FROM jsonb_to_recordset(${JSON.stringify(receipts)}::jsonb) AS x(id bigint,digest text)
    ON CONFLICT DO NOTHING`.execute(runtime.db);
  await writeFile(reportPath,JSON.stringify({checkedAt:new Date().toISOString(),database,graph:index.graph,
    indexed:ids.length,existingInApplication:local.length,foundInRegistry:shared.size,verifiedProtocols:receipts.length,rows},null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({total:rows.length,statuses:rows.reduce((a,r)=>({...a,[r.status]:(a[r.status]??0)+1}),{})}));
}finally{await isolated.destroy();await registry.close();await runtime.close();}
