import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access,readFile,writeFile} from 'node:fs/promises';
import {createDatabase,PandaScoreQuotaRepository,PlayerCatalogueRepository,RoleProfileRepository,RosterCatalogueRepository,sql} from '../../packages/db/dist/index.js';
import {ArchiveEvidenceClient,DurablePandaScoreBudget,OpenDotaClient,OpenDotaError,PandaScoreClient,PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';

const [annualPath,stageId,leagueId,output,...extra]=process.argv.slice(2);
const localReport=/^\.tools\/[a-zA-Z0-9_-]+\.json$/;
assert(localReport.test(annualPath)&&localReport.test(output)&&!extra.length&&[stageId,leagueId].every(v=>/^[1-9]\d{0,18}$/.test(v)),
 'Usage: collect-stage-organization-evidence.mjs .tools/ANNUAL.json STAGE_ID VALVE_LEAGUE_ID .tools/NEW.json');
const annualBytes=await readFile(annualPath);
await access(output).then(()=>{throw Error('Output already exists');},err=>{if(err.code!=='ENOENT')throw err;});
const annual=JSON.parse(annualBytes);
assert.equal(annual.format,'pandascore-annual-team-link-audit-v1');
const stages=annual.stages.filter(s=>s.id===stageId);
assert.equal(stages.length,1,'Unknown or duplicate annual stage');
const [stage]=stages;
assert(stage.teams.length&&new Set(stage.teams).size===stage.teams.length,'Annual stage has no distinct entrants');
assert(annual.localLeagues.some(l=>l.id===leagueId),'League absent from annual local inventory');
const db=createDatabase(process.env.DATABASE_URL);
try{
 const client=new PandaScoreClient({apiToken:process.env.PANDASCORE_API_TOKEN,maxRequests:3},
  {budget:new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db))});
 const meetings=await client.getQualifierMeetings(stageId);
 const members=new Set(stage.teams);
 const finished=meetings.data.filter(m=>m.status==='finished'&&!m.forfeit&&m.begin_at&&m.opponents.length===2&&
  m.opponents.every(o=>members.has(o.opponent.id))).map(m=>{
   const games=m.games.filter(g=>g.status==='finished'&&!g.forfeit);
   assert(new Set(games.map(g=>g.id)).size===games.length&&new Set(games.map(g=>g.position)).size===games.length,'Duplicate played game');
   return {id:m.id,startedAt:m.begin_at,gameCount:games.length,teams:m.opponents.map(o=>o.opponent.id)};
  }).filter(m=>m.gameCount>0);
 assert(finished.length,'No completed meetings with two annual entrants and played maps');
 const rosters=await client.getTournamentRosters(stageId);
 const entrants=rosters.data.filter(t=>members.has(t.providerTeamId));
 assert(entrants.length>=2,'Insufficient stage rosters');
 const valve=new ArchiveEvidenceClient({maxRequests:1});
 const grid=await valve.getCurrentLeagueGrid(leagueId);
 const series=grid.series.filter(s=>s.match_ids?.length&&finished.some(m=>Math.abs(s.start_time*1000-Date.parse(m.startedAt))<=90*60_000))
  .map(s=>({id:s.series_id,startedAt:new Date(s.start_time*1000).toISOString(),teams:[s.team_id_1,s.team_id_2],maps:s.match_ids}));
 const mapIds=series.flatMap(s=>s.maps);
 const local=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
  await sql`SET TRANSACTION READ ONLY`.execute(tx);
  const {rows:owners}=await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx);
  assert.equal(owners.length,1,'One active catalogue owner required');
  const catalogue=new PlayerCatalogueRepository(tx);
  const links=new Map();
  for(const t of entrants)for(const p of t.players){
   const {rows}=await catalogue.link(owners[0].id,p.providerPlayerId);
   if(rows.length===1)links.set(p.providerPlayerId,rows[0]);
  }
  const ids=[...new Set([...links.values()].map(l=>l.playerId))];
  const identities=await new RoleProfileRepository(tx).identities(ids);
  const verified=new Map(identities.filter(i=>i.identityStatus==='verified').map(i=>[i.playerId,i.accountIds[0]]));
  const teams=[];
  const bindings=new RosterCatalogueRepository(tx);
  for(const t of entrants){
   const registered=new Map(t.players.flatMap(p=>{
    const link=links.get(p.providerPlayerId);
    return link&&verified.get(link.playerId)===link.accountId?[[p.providerPlayerId,link.accountId]]:[];
   }));
   const row={id:t.providerTeamId,name:t.name,accounts:[...registered.values()]};
   // A registered reserve can be omitted only using the owner's verified five.
   if(row.accounts.length>5&&new Set(row.accounts).size===row.accounts.length){
    const saved=await bindings.latest(owners[0].id,t.providerTeamId);
    if(saved?.usable&&saved.players.every(p=>p.identityStatus==='verified'&&registered.get(p.providerPlayerId)===p.accountId)&&
      new Set(saved.players.map(p=>p.accountId)).size===5){
     teams.push({...row,accounts:saved.players.map(p=>p.accountId),registeredAccounts:row.accounts,bindingRevision:saved.revision});
     continue;
    }
   }
   teams.push(row);
  }
  const {rows:maps}=await sql`SELECT m.id,m.started_at AS "startedAt",r.opendota_team_id AS radiant,d.opendota_team_id AS dire,
    ARRAY(SELECT p.source_account_id::text FROM match_players p WHERE p.match_id=m.id AND p.side='radiant' AND p.player_slot BETWEEN 0 AND 4 ORDER BY p.player_slot) AS "radiantAccounts",
    ARRAY(SELECT p.source_account_id::text FROM match_players p WHERE p.match_id=m.id AND p.side='dire' AND p.player_slot BETWEEN 128 AND 132 ORDER BY p.player_slot) AS "direAccounts"
   FROM matches m JOIN leagues l ON l.id=m.league_id JOIN teams r ON r.id=m.radiant_team_id JOIN teams d ON d.id=m.dire_team_id
   WHERE m.id=ANY(${mapIds}::bigint[]) AND l.opendota_league_id=${leagueId} AND m.is_pro IS TRUE AND m.ingest_state<>'conflict'
    AND m.radiant_win IS NOT NULL AND m.duration_seconds>0 AND m.started_at+make_interval(secs=>m.duration_seconds)<=transaction_timestamp()
   ORDER BY m.id`.execute(tx);
  return {teams,maps};
 });
 // One missing protocol per series, up to ten requests for the whole stage. Never import these maps.
 const rpm=Number(process.env.OPENDOTA_RPM_BUDGET??45);
 const od=new OpenDotaClient({apiKey:process.env.OPENDOTA_API_KEY,maxRequests:10,requestsPerMinute:rpm,attempts:1},{
  budget:new PostgresProviderBudget(db,{rpm,daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)})});
 const details=[];
 let stopped;
 const accounts=local.teams.flatMap(t=>t.accounts);
 const eligible=new Set(local.teams.filter(t=>t.accounts.length>=4&&t.accounts.length<=5&&
  t.accounts.every(a=>accounts.indexOf(a)===accounts.lastIndexOf(a))).map(t=>t.id));
 for(const s of series){
  if(details.length>=10)break;
  if(!s.teams.every(Boolean)||s.teams[0]===s.teams[1])continue;
  if(!finished.some(m=>m.gameCount===s.maps.length&&m.teams.every(id=>eligible.has(id))&&
   Math.abs(Date.parse(m.startedAt)-Date.parse(s.startedAt))<=90*60_000))continue;
  if(s.maps.some(id=>local.maps.some(m=>m.id===id)))continue;
  let observation;
  try{observation=await od.getMatch(s.maps[0]);}
  catch(error){
   if(!(error instanceof OpenDotaError))throw error;
   stopped={mapId:s.maps[0],code:error.code,retryAfterMs:error.retryAfterMs};
   break;
  }
  const {data:m,source}=observation;
  details.push(source);
  if(m.leagueid!==leagueId||m.series_id!==s.id||!m.start_time||!m.duration||typeof m.radiant_win!=='boolean'||
   (m.start_time+m.duration)*1000>Date.now())continue;
  const players=m.players??[];
  const slots=[0,1,2,3,4,128,129,130,131,132];
  if(players.length!==10||slots.some(slot=>players.filter(p=>p.player_slot===slot).length!==1))continue;
  const playedAccounts=slots.map(slot=>players.find(p=>p.player_slot===slot).account_id??null);
  local.maps.push({id:m.match_id,startedAt:new Date(m.start_time*1000).toISOString(),radiant:m.radiant_team_id,dire:m.dire_team_id,
   radiantAccounts:playedAccounts.slice(0,5),direAccounts:playedAccounts.slice(5)});
 }
 const report={format:'annual-stage-organization-evidence-v1',reviewedAt:new Date().toISOString(),stage,leagueId,
  annualSha256:createHash('sha256').update(annualBytes).digest('hex'),
  sources:{meetings:meetings.source,rosters:rosters.source,grid:grid.source,details,stopped},meetings:finished,series,...local};
 const bytes=JSON.stringify(report,null,2)+'\n';
 await writeFile(output,bytes,{flag:'wx'});
 console.log(JSON.stringify({stageId,meetings:finished.length,series:series.length,mapProtocols:local.maps.length,detailRequests:details.length,
  stopped,verifiedAccounts:local.teams.map(t=>[t.name,t.accounts.length]),sha256:createHash('sha256').update(bytes).digest('hex')}));
}finally{await db.destroy();}
