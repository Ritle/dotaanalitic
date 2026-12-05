import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {createProviderRuntime,IngestionService,SharedPlayerMapRegistry,replaySharedPlayerMap,
  classifyLeague,parseSource} from '../../packages/ingestion/dist/index.js';
import {exposedIds} from './backfill-shared-player-history.mjs';
import audit from '../../docs/evidence/2026-tournament-history-coverage-audit.json' with {type:'json'};

const [reportPath]=process.argv.slice(2);
assert(reportPath,'report_path_required');
const bytes=await readFile(audit.sources.dl30.file);
assert.equal(createHash('sha256').update(bytes).digest('hex'),audit.sources.dl30.sha256);
const proofs=new Map(JSON.parse(bytes.toString().trimStart()).rows.map(r=>[r.mapId,r]));
const ids=audit.results.filter(g=>g.source==='dl30').flatMap(g=>g.missing);
assert.equal(ids.length,117);
assert.equal(new Set(ids).size,ids.length);
for(const group of audit.results.filter(g=>g.source==='dl30')){
  for(const id of group.missing){
    const proof=proofs.get(id);
    assert(proof?.stageId===group.stageId && proof.status==='verified' && proof.radiantComplete && proof.direComplete,'missing_proof');
  }
}
const url=new URL(process.env.DATABASE_URL);
assert(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/dota_analytics');
url.pathname='/dota_dl30_descriptive_isolated';
const allowed=await exposedIds(ids),runtime=createProviderRuntime(process.env,200);
const isolated=createDatabase(url.href),registry=new SharedPlayerMapRegistry(createDatabase(process.env.RESEARCH_DATABASE_URL));
const results=[];
try{
  const slots=(db,id)=>sql`SELECT p.source_account_id AS account,p.player_id AS player
    FROM matches m JOIN match_players p ON p.match_id=m.id JOIN leagues l ON l.id=m.league_id
    WHERE m.id=${id} AND l.opendota_league_id=20359 AND m.is_pro IS TRUE AND m.ingest_state='accepted'
    AND m.radiant_win IS NOT NULL AND m.duration_seconds>0 ORDER BY p.player_slot`.execute(db);
  const shared=await registry.find(ids);
  const reviewed=await sql`SELECT c.match_id AS id,s.tournament_id AS stage,c.evidence->'map' AS map
    FROM closed_qualifier_candidates c JOIN closed_qualifier_stages s ON s.id=c.stage_id
    WHERE c.match_id=ANY(${ids}::bigint[]) AND c.status='verified' AND s.enabled AND s.league_id=20359`.execute(runtime.db);
  const reviewedAccounts=new Map(reviewed.rows.filter(r=>proofs.get(r.id)?.stageId===r.stage)
    .map(r=>[r.id,[...r.map.radiant.accounts,...r.map.dire.accounts]]));
  let heroes,leagues,stop;
  for(const id of ids){
    const working=allowed.has(id),db=working?runtime.db:isolated;
    const row={id,stage:proofs.get(id)?.stageId,target:working?'working':'isolated'};
    try{
      let existing=(await slots(db,id)).rows;
      if(existing.length===0){
        if(stop){results.push({...row,status:'deferred',reason:stop});continue;}
        const proof=proofs.get(id);
        const obs=shared.has(id)?replaySharedPlayerMap(shared.get(id),id):await runtime.client.getMatchSource(id);
        const {match}=parseSource(obs,id);
        assert(match && match.leagueid==='20359' && match.radiant_team_id===proof.radiantId &&
          match.dire_team_id===proof.direId && match.radiant_win===proof.radiantWon &&
          (!match.series_id||match.series_id===proof.seriesId),'detail_disagrees_with_review');
        leagues??=await runtime.client.getLeagues();
        assert.equal(classifyLeague(leagues.data.find(l=>l.leagueid===match.leagueid)?.tier),true);
        heroes??=await runtime.client.getHeroes();
        await db.transaction().execute(async tx=>{
          const importer=new IngestionService(tx,{getMatchSource:()=>obs,getLeagues:()=>leagues,getHeroes:()=>heroes});
          assert.equal((await importer.ingest(id,{queueReplayPatch:true})).status,'accepted');
          existing=(await slots(tx,id)).rows;
          assert(existing.length===10 && existing.every(p=>p.account) && new Set(existing.map(p=>p.account)).size===10);
          if(reviewedAccounts.has(id))assert.deepEqual(existing.map(p=>p.account),reviewedAccounts.get(id),'reviewed_slots_changed');
        });
        row.source=shared.has(id)?'shared_registry':'opendota';
      }
      assert(existing.length===10 && existing.every(p=>p.account) && new Set(existing.map(p=>p.account)).size===10);
      if(reviewedAccounts.has(id))assert.deepEqual(existing.map(p=>p.account),reviewedAccounts.get(id),'reviewed_slots_changed');
      results.push({...row,status:'verified',slots:existing,reviewedSlotsMatched:reviewedAccounts.has(id)});
    }catch(error){
      const code=error.code==='ERR_ASSERTION'?error.message.split('\n')[0]:error.code??'import_failure';
      results.push({...row,status:'failed',reason:code});
      if(['source_rate_limited','request_budget_exhausted'].includes(code))stop=code;
    }
  }
  await writeFile(reportPath,JSON.stringify({checkedAt:new Date().toISOString(),results},null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({verified:results.filter(r=>r.status==='verified').length,total:results.length}));
}finally{await isolated.destroy();await registry.close();await runtime.close();}
