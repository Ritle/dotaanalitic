import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sql} from '../../../../packages/db/dist/index.js';
import {TournamentMapListSchema,TournamentMapOrganizationsSchema} from '../../../../packages/contracts/dist/index.js';
import {mapFives} from '../../../../packages/ingestion/dist/index.js';

const hash=text=>createHash('sha256').update(text).digest('hex');
const normalize=s=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const hour=3600000;

// Match the full named edition, never the league brand or an entrant alone.
export function resolveStages(stages,entries,now){
 const found=[];
 for(const {stage,league,edition} of stages){
  if(stages.filter(s=>s.stage===stage).length!==1)continue;
  const season=/^(#\s*|season\s+)(\d{1,3})(?:\s+(20\d\d))?$/i.exec(edition.trim());
  if(!season||!normalize(league))continue;
  const year=season[3];
  if(year&&![now.getUTCFullYear(),new Date(+now-30*24*hour).getUTCFullYear()].includes(Number(year)))continue;
  const title=normalize(league+' '+season[1]+season[2]);
  const options=entries.filter(l=>l.name&&[title,year?title+' '+year:title].includes(normalize(l.name)));
  if(options.length!==1||options[0].tier!=='professional'||options[0].name.length>256)continue;
  found.push({stage,league,edition,id:options[0].leagueid,name:options[0].name});
 }
 return found;
}

export function project(observation,leagueId,known,cutoff){
 const {data:{rows},source,rawBody}=observation;
 assert(hash(rawBody)===source.payloadSha256&&source.endpoint.startsWith('/explorer?'));
 const groups=new Map();
 for(const r of rows){
  assert(r.leagueid===leagueId&&!known.includes(r.match_id)&&r.radiant_team_id!==r.dire_team_id);
  assert(r.start_time*1000<+cutoff&&r.start_time*1000>=+cutoff-30*24*hour-999);
  if(!groups.has(r.match_id))groups.set(r.match_id,[]);
  groups.get(r.match_id).push(r);
 }
 assert(groups.size<=50);
 const maps=[];
 for(const [mapId,players] of groups){
  const first=players[0];
  const fields=['start_time','radiant_team_id','dire_team_id','radiant_name','dire_name'];
  assert(players.every(p=>fields.every(field=>p[field]===first[field])));
  const fives=mapFives({players});
  if(!fives.radiant&&!fives.dire)continue;
  maps.push(TournamentMapOrganizationsSchema.parse({mapId,status:'ready',
   startedAt:new Date(first.start_time*1000).toISOString(),
   source:{provider:'opendota',fetchedAt:source.fetchedAt,payloadSha256:source.payloadSha256},
   sides:['radiant','dire'].map(side=>({side,externalTeamId:first[side+'_team_id'],
    name:first[side+'_name'],...(fives[side]?{players:fives[side]}:{})}))}));
 }
 return {maps,scanned:groups.size};
}

export async function collect(db,client){
 return db.transaction().execute(async tx=>{
  await sql`SET LOCAL lock_timeout='3s'`.execute(tx);
  const [{held,now}]=(await sql`SELECT pg_try_advisory_xact_lock(20635,749) held,clock_timestamp() AS now`.execute(tx)).rows;
  if(!held)return {status:'busy'};
  const stages=(await sql`SELECT * FROM tournament_maps.active ORDER BY stage`.execute(tx)).rows;
  await sql`DELETE FROM tournament_maps.selection`.execute(tx);
  if(!stages.length)return {status:'idle'};
  let directory=(await sql`SELECT entries FROM tournament_maps.directory
    WHERE checked BETWEEN now()-interval '12 hours' AND now()`.execute(tx)).rows[0]?.entries;
  if(!directory){
   const {data}=await client.getLeagues();
   directory=data.filter(l=>l.name).map(({leagueid,name,tier})=>({leagueid,name,tier}));
   await sql`INSERT INTO tournament_maps.directory(checked,entries) VALUES(now(),${JSON.stringify(directory)}::jsonb)
    ON CONFLICT(singleton) DO UPDATE SET checked=excluded.checked,entries=excluded.entries`.execute(tx);
  }
  const matches=resolveStages(stages,directory,now);
  for(const s of matches)await sql`INSERT INTO tournament_maps.selection(stage,league,edition,league_id)
   VALUES(${s.stage},${s.league},${s.edition},${s.id})`.execute(tx);
  const summary={stages:stages.length,matched:matches.length,leagues:new Set(matches.map(s=>s.id)).size};
  // Rotate across events. A fresh event must not occupy the entire shared quota.
  const due=(await sql`SELECT DISTINCT s.league_id::text id,c.checked,c.body,c.digest
   FROM tournament_maps.selection s LEFT JOIN tournament_maps.cache c USING(league_id)
   LEFT JOIN tournament_maps.retry r USING(league_id)
   WHERE (c.checked IS NULL OR c.checked<=now()-interval '55 minutes') AND (r.after_at IS NULL OR r.after_at<=now())
   ORDER BY c.checked NULLS FIRST,id LIMIT 1`.execute(tx)).rows[0];
  if(!due)return {status:'idle',...summary};
  const league=matches.find(s=>s.id===due.id);
  const base={leagueId:league.id,leagueName:league.name,tournamentId:league.stage};
  let previous=[];
  if(due.body){
   assert(hash(due.body)===due.digest);
   const cached=TournamentMapListSchema.parse({...JSON.parse(due.body),tournamentId:league.stage});
   assert(cached.leagueId===due.id&&cached.checkedAt===due.checked.toISOString());
   if(cached.leagueName===league.name)previous=cached.maps.filter(m=>Date.parse(m.startedAt)>+now-30*24*hour);
  }
  const known=previous.filter(m=>m.sides.every(s=>s.players)||+now-Date.parse(m.source.fetchedAt)<6*hour).map(m=>m.mapId);
  let observation,projection;
  try{
   observation=await client.getTournamentMapRosters(league.id,known,now.toISOString());
   projection=project(observation,league.id,known,now);
  }catch(e){
   // Keep the last good receipt and give other leagues a turn, even on a bad response.
   const delay=Math.max(90*60000,Number.isFinite(e.retryAfterMs)?e.retryAfterMs:0);
   await sql`INSERT INTO tournament_maps.retry VALUES(${league.id},clock_timestamp()+${delay}*interval '1 millisecond')
     ON CONFLICT(league_id) DO UPDATE SET after_at=excluded.after_at`.execute(tx);
   return {status:'deferred',league:league.id,reason:/^source_[a-z_]+$/.test(e.code??'')?e.code:'invalid_data_or_quota'};
  }
  const {maps:added,scanned}=projection;
  const byId=new Map(previous.map(m=>[m.mapId,m]));
  for(const m of added)byId.set(m.mapId,m);
  const maps=[...byId.values()].sort((a,b)=>b.startedAt.localeCompare(a.startedAt)||b.mapId.localeCompare(a.mapId)).slice(0,100);
  const checkedAt=observation.source.fetchedAt;
  const {tournamentId,...result}=TournamentMapListSchema.parse({...base,checkedAt,maps});
  const body=JSON.stringify(result);
  await sql`INSERT INTO tournament_maps.cache(league_id,checked,body,digest)
    VALUES(${league.id},${checkedAt},${body},${hash(body)})
    ON CONFLICT(league_id) DO UPDATE SET checked=excluded.checked,body=excluded.body,digest=excluded.digest`.execute(tx);
  return {status:'checked',...summary,league:league.id,scanned,added:added.length,maps:maps.length,
    fives:maps.flatMap(m=>m.sides).filter(s=>s.players).length,requests:client.requestsUsed};
 });
}
