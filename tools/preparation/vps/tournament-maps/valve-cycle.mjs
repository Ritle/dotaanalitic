import {sql} from '../../../../packages/db/dist/index.js';
import {projectValveRoster,valveRosterList} from './valve-review.mjs';

// Approved by the schedule + grid review. A title alone is never a route.
const epc={leagueId:'20212',leagueKey:'5576',editionId:'11314',
 league:'Esports Pro Circuit',edition:'Season 5 2026'};
const minute=60000;
export async function collectValve(db,client,route=epc){
 const {leagueId,leagueKey,editionId,league,edition}=route;
 const season=leagueKey+'/'+editionId;
 const run=async tx=>{
  await sql`SET LOCAL lock_timeout='3s'`.execute(tx);
  const [{held,now}]=(await sql`SELECT pg_try_advisory_xact_lock(20635,750) held,clock_timestamp() AS now`.execute(tx)).rows;
  if(!held)return {status:'busy'};
  const stages=(await sql`SELECT a.* FROM (SELECT *,count(*) OVER (PARTITION BY stage) n FROM tournament_maps.active) a
    WHERE n=1 AND league_key=${leagueKey} AND edition_id=${editionId} AND league=${league} AND edition=${edition}
    AND NOT EXISTS (SELECT FROM tournament_maps.opendota_available o
      WHERE o.stage=a.stage AND jsonb_array_length(o.body::jsonb->'maps')>0)
    ORDER BY stage`.execute(tx)).rows;
  const ids=stages.map(s=>s.stage);
  // A fresh primary hides a valid standby immediately. Keep it until expiry
  // so a transient primary disappearance during cooldown needs no requests.
  await sql`DELETE FROM tournament_maps.valve_lists v WHERE v.league_id=${leagueId}
    AND (v.season_id<>${season} OR v.grid_at<now()-interval '6 hours' OR NOT EXISTS (
     SELECT FROM tournament_maps.active a WHERE a.stage=v.stage::text AND a.league=v.league AND a.edition=v.edition
       AND a.league_key=${leagueKey} AND a.edition_id=${editionId}))`.execute(tx);
  if(!stages.length)return {status:'idle'};
  const [state]=(await sql`SELECT * FROM tournament_maps.valve_state WHERE league_id=${leagueId}`.execute(tx)).rows;
  if(state?.retry_at>now)return {status:'waiting',retryAt:state.retry_at.toISOString()};
  const fixtures=(await sql`SELECT * FROM tournament_maps.fixtures`.execute(tx)).rows
   .map(f=>({...f,fetched_at:f.fetched_at.toISOString()}));
  if(!fixtures.some(f=>f.league_key===leagueKey&&f.edition_id===editionId)){
   await sql`DELETE FROM tournament_maps.valve_lists WHERE league_id=${leagueId}`.execute(tx);
   return {status:'awaiting_fixtures'};
  }
  const same=state?.season_id===season;
  const previous=same?state.proofs:{};
  let grid=same?state.grid:null;
  const proofs={};
  let retryMs=0,status='checked',list,reason;
  try{
   if(!grid||Date.parse(grid.source.fetchedAt)<=+now-90*minute)
    grid=await client.getCurrentLeagueGrid(leagueId);
   const input={leagueId,leagueKey,editionId,grid,fixtures,readMap:async mapId=>{
    const cached=previous[mapId];
    return proofs[mapId]=cached&&Date.parse(cached.fetchedAt)>+now-24*60*minute?cached:
     projectValveRoster(await client.getCurrentLeagueMap(leagueId,mapId),leagueId,mapId);
   }};
   list=await valveRosterList(input,stages[0]);
   if(!list)status='no_matches';
  }catch(e){
   if(e.code==='archive_request_budget_exhausted')status='partial';
   else{
    status='deferred';
    retryMs=Math.max(30*minute,e.retryAfterMs??0);
    reason=/^archive_[a-z_]+$/.test(e.code??'')?e.code:'invalid_evidence';
    if(reason==='invalid_evidence'){
     // On a binding failure, do not continue serving a contradicted projection.
     grid=null;
     await sql`DELETE FROM tournament_maps.valve_lists WHERE league_id=${leagueId}`.execute(tx);
    }
   }
  }
  // A transient failure while refreshing the grid must not discard verified
  // accounts from the previous pass. Revalidate each before using it again.
  const saved=reason==='invalid_evidence'?{}:status==='partial'||status==='deferred'?{...previous,...proofs}:proofs;
  const next=retryMs?new Date(Date.now()+retryMs):
   status==='partial'?now:new Date(Date.parse(grid.source.fetchedAt)+90*minute);
  await sql`INSERT INTO tournament_maps.valve_state(league_id,season_id,retry_at,grid,proofs)
   VALUES(${leagueId},${season},${next},${grid?JSON.stringify(grid):null}::jsonb,${JSON.stringify(saved)}::jsonb)
   ON CONFLICT(league_id) DO UPDATE SET season_id=excluded.season_id,retry_at=excluded.retry_at,
    grid=excluded.grid,proofs=excluded.proofs`.execute(tx);
  if(status==='no_matches')await sql`DELETE FROM tournament_maps.valve_lists WHERE league_id=${leagueId}`.execute(tx);
  if(list)for(const {stage} of stages){
   const body=JSON.stringify({...list,tournamentId:stage});
   await sql`INSERT INTO tournament_maps.valve_lists(stage,league_id,season_id,league,edition,checked,grid_at,body,digest)
    VALUES(${stage},${leagueId},${season},${league},${edition},${list.checkedAt},${list.grid.fetchedAt},
      ${body},encode(sha256(convert_to(${body},'UTF8')),'hex'))
    ON CONFLICT(stage) DO UPDATE SET league_id=excluded.league_id,season_id=excluded.season_id,
      league=excluded.league,edition=excluded.edition,checked=excluded.checked,grid_at=excluded.grid_at,
      body=excluded.body,digest=excluded.digest`.execute(tx);
  }
  return {status,reason,leagueId,stages:ids,receipts:Object.keys(saved).length,maps:list?.maps.length??0,
   requests:client.requestStats.attempts,retryAt:next.toISOString()};
 };
 return db.isTransaction?run(db):db.transaction().execute(run);
}
