import {createHash} from 'node:crypto';
import {sql} from '../../../../packages/db/dist/index.js';
import {RecentLeagueListSchema} from '../../../../packages/contracts/dist/index.js';
import {leaguePlan,projectMap,projectValveRoster,reviewSides} from './valve-review.mjs';
import {collectValve} from './valve-cycle.mjs';

// The same Valve ID hosts multiple events. Scope both series and maps by SGT
// calendar days. Never turn a Valve series ID into a PandaScore fixture.
export const sea={leagueId:'20277',season:'epl-sea-21',leagueName:'EPL World Series SEA · Season 21',
 startsAt:'2026-12-07T16:00:00.000Z',endsAt:'2026-12-27T16:00:00.000Z'};
const minute=60000,day=1440*minute;
const hash=text=>createHash('sha256').update(text).digest('hex');
function deferred(e){
 const reason=/^archive_[a-z_]+$/.test(e.code??'')?e.code:'invalid_evidence';
 const retryAt=new Date(Date.now()+Math.max(30*minute,e.retryAfterMs??0)).toISOString();
 return {status:'deferred',reason,retryAt};
}

export async function collectRecent(client,state,route,now){
 const {leagueId,leagueName,startsAt,endsAt}=route;
 const previous=state?.season_id===route.season?state:null;
 let grid=previous?.grid;
 const proofs={},maps=[];
 let rejected=0,partial=false,pause;
 if(!grid||Date.parse(grid.source.fetchedAt)<=+now-90*minute)
  grid=await client.getCurrentLeagueGrid(leagueId);
 const plan=leaguePlan(grid,route,new Date(Math.max(+now,Date.now())));
 const {payloadSha256,fetchedAt}=grid.source;
 for(const {game,mapId} of plan){
  const cached=previous?.proofs[mapId];
  if(cached?.rejected===fetchedAt){proofs[mapId]=cached;rejected++;continue;}
  let proof=cached?.fetchedAt&&Date.parse(cached.fetchedAt)>+now-day?cached:null;
  if(!proof){
   if(partial)continue; // Still validate older cached maps after hitting the request limit.
   let observation;
   try{observation=await client.getCurrentLeagueMap(leagueId,mapId);}
   catch(e){
    if(e.code==='archive_http_error'&&e.status===404){
     proofs[mapId]={rejected:fetchedAt};rejected++;continue;
    }
    if(e.code!=='archive_request_budget_exhausted')pause=deferred(e);
    partial=true;continue;
   }
   try{proof=projectValveRoster(observation,leagueId,mapId,true);}
   catch{proofs[mapId]={rejected:fetchedAt};rejected++;continue;}
  }
  try{
   const m=projectMap(proof,leagueId,game,mapId);
   if(m.startedAt<startsAt||m.startedAt>=endsAt||m.startedAt>=fetchedAt||
      Date.parse(m.startedAt)<game.start_time*1000||Date.parse(m.fetchedAt)>Math.max(+now,Date.now()))throw Error('map_window');
   maps.push({status:'ready',mapId,startedAt:m.startedAt,sides:reviewSides(m,proof),
    source:{provider:'valve',scope:'league_roster_only',leagueId,seriesId:m.seriesId,
     fetchedAt:m.fetchedAt,payloadSha256:m.payloadSha256}});
   proofs[mapId]=proof;
  }catch{proofs[mapId]={rejected:fetchedAt};rejected++;}
 }
 const checkedAt=[fetchedAt,...maps.map(m=>m.source.fetchedAt)].sort().at(-1);
 const body=maps.length?JSON.stringify(RecentLeagueListSchema.parse({leagueId,leagueName,startsAt,endsAt,
  checkedAt,grid:{fetchedAt,payloadSha256},maps})):null;
 return {grid:{source:grid.source,series:grid.series,...body?{review:{body,digest:hash(body)}}:{}},proofs,
  report:{leagueId,status:partial?'partial':rejected?'incomplete':maps.length?'checked':'no_maps',
   eligible:plan.length,maps:maps.length,rejected,remaining:plan.length-maps.length-rejected,...pause}};
}

// Share one request budget, provider cooldown and transaction lock. The
// previous stage-bound collector takes priority. Older installations still work.
export async function collectValveSources(db,client,route=sea){
 return db.transaction().execute(async tx=>{
  await sql`SET LOCAL lock_timeout='3s'`.execute(tx);
  const [{held,enabled,now}]=(await sql`SELECT pg_try_advisory_xact_lock(20635,750) held,
   to_regclass('tournament_maps.recent_leagues') IS NOT NULL enabled,clock_timestamp() AS now`.execute(tx)).rows;
  if(!held)return {valve:{status:'busy'}};
  const {leagueId,season}=route;
  const [state]=enabled?(await sql`SELECT * FROM tournament_maps.valve_state WHERE league_id=${leagueId}`.execute(tx)).rows:[];
  if(state?.retry_at>now)return {valve:{status:'waiting',retryAt:state.retry_at.toISOString()}};
  const valve=await collectValve(tx,client);
  if(!enabled||+now<Date.parse(route.startsAt)||+now>=Date.parse(route.endsAt)+day)return {valve};
  let saved=null,next=now,recent;
  if(valve.status==='deferred'){
   next=new Date(valve.retryAt);
   recent={leagueId,status:'waiting',retryAt:valve.retryAt};
  }else if(valve.status==='partial'){
   return {valve,recent:{leagueId,status:'waiting'}};
  }else{
   try{
    saved=await collectRecent(client,state,route,now);
    recent=saved.report;
    if(recent.retryAt)next=new Date(recent.retryAt);
   }catch(e){
    if(e.code==='archive_request_budget_exhausted')return {valve,recent:{leagueId,status:'waiting'}};
    recent={leagueId,...deferred(e)};
    if(recent.reason==='invalid_evidence')saved={grid:null,proofs:{}};
    next=new Date(recent.retryAt);
   }
  }
  const retained=saved??(state?.season_id===season?state:null);
  await sql`INSERT INTO tournament_maps.valve_state(league_id,season_id,retry_at,grid,proofs)
   VALUES(${leagueId},${season},${next},${retained?.grid?JSON.stringify(retained.grid):null}::jsonb,
    ${JSON.stringify(retained?.proofs??{})}::jsonb)
   ON CONFLICT(league_id) DO UPDATE SET season_id=excluded.season_id,retry_at=excluded.retry_at,
    grid=excluded.grid,proofs=excluded.proofs`.execute(tx);
  return {valve,recent,requests:client.requestStats.attempts};
 });
}
