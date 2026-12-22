import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sql} from '../../../../packages/db/dist/index.js';
import {TournamentMapListSchema,TournamentMapOrganizationsSchema} from '../../../../packages/contracts/dist/index.js';
import {mapFives} from '../../../../packages/ingestion/dist/index.js';

const hash=text=>createHash('sha256').update(text).digest('hex');
const normalize=s=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const hour=3600000;

const validId=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
// A yearly title is only a discovery hint. It requires a separate schedule check below.
export function resolveStages(stages,entries,now,unmatched=[]){
 const found=[];
 for(const {stage,league,edition,league_key,edition_id} of stages){
  if(stages.filter(s=>s.stage===stage).length!==1)continue;
  const season=/^(#\s*|season\s+)(\d{1,3})(?:\s+(20\d\d))?$/i.exec(edition.trim());
  if(!season||!normalize(league))continue;
  const year=season[3];
  if(year&&![now.getUTCFullYear(),new Date(+now-30*24*hour).getUTCFullYear()].includes(Number(year)))continue;
  const title=normalize(league+' '+season[1]+season[2]);
  let options=entries.filter(l=>l.name&&[title,year?title+' '+year:title].includes(normalize(l.name)));
  let seasonId=null;
  if(!options.length&&year&&validId(league_key)&&validId(edition_id)){
   options=entries.filter(l=>l.name&&normalize(l.name)===normalize(league+' '+year));
   seasonId=league_key+'/'+edition_id;
   if(!options.length)unmatched.push({stage,league,edition,seasonId,league_key});
  }
  if(options.length!==1||options[0].tier!=='professional'||options[0].name.length>256)continue;
  found.push({stage,league,edition,id:options[0].leagueid,name:options[0].name,seasonId,league_key});
 }
 return found.filter(a=>found.every(b=>a.id!==b.id||a.seasonId===b.seasonId));
}

// Keep punctuation and digits. Only an unambiguous leading "Team " can vary.
const teamKey=value=>(value??'').normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ').replace(/^team /,'');
const pairKey=(a,b)=>a&&b&&a!==b?JSON.stringify([a,b].sort()):null;
export function seasonFilter(league,fixtures,now){
 const games=[];
 const ids=new Map();
 for(const f of fixtures){
  const start=Date.parse(f.scheduled);
  if(![f.fixture,f.league_key,f.edition_id,f.first_id,f.second_id].every(validId)||
     f.first_id===f.second_id||!['1','3','5'].includes(f.format)||
     !(f.fetched_at<start&&start<=+now&&start>=+now-31*24*hour))continue;
  const a=teamKey(f.first_name),b=teamKey(f.second_name),pair=pairKey(a,b);
  if(!pair)continue;
  const target=f.league_key+'/'+f.edition_id===league.seasonId&&f.edition===league.edition&&f.league===league.league;
  if(target)for(const [key,id] of [[a,f.first_id],[b,f.second_id]]){
   if(!ids.has(key))ids.set(key,new Set());
   ids.get(key).add(id);
  }
  games.push({pair,a,b,teamIds:[f.first_id,f.second_id],target,day:new Date(start).toISOString().slice(0,10),seenAt:+f.fetched_at,
   earliest:start-hour/2,latest:start+Number(f.format)*90*60000,limit:Number(f.format)});
 }
 const usable=g=>g.target&&ids.get(g.a).size===1&&ids.get(g.b).size===1;
 const eligible=games.filter(usable);
 if(!eligible.length)return null;
 const fromAt=new Date(Math.min(...eligible.map(g=>g.earliest))).toISOString();
 return {fromAt,eligible,select(maps,onGroup){
  const grouped=new Map(),teams=new Map();
  for(const map of maps){
   const [a,b]=map.sides.map(s=>teamKey(s.name)),at=Date.parse(map.startedAt);
   const pair=pairKey(a,b);
   const candidates=games.filter(g=>g.pair===pair&&at>=g.earliest&&at<g.latest);
   if(candidates.length!==1||!usable(candidates[0])||candidates[0].seenAt>=at)continue;
   const game=candidates[0];
   if(!grouped.has(game))grouped.set(game,[]);
   grouped.get(game).push(map);
   for(const side of map.sides){
    const name=teamKey(side.name);
    if(!teams.has(name))teams.set(name,new Set());
    teams.get(name).add(side.externalTeamId);
   }
  }
  return [...grouped].flatMap(([g,rows])=>{
   if(rows.length>g.limit||teams.get(g.a).size!==1||teams.get(g.b).size!==1)return [];
   if(onGroup&&!onGroup(g))return [];
   return rows;
  });
 }};
}

// Only infer a tournament lookup. Never turn a team-name match into an account or organization link.
function pairCandidates(unmatched,fixtures,now,fromAt){
 const result=[];
 for(const event of unmatched){
  const filter=seasonFilter(event,fixtures,now);
  if(!filter)continue;
  const games=filter.eligible.filter(g=>g.earliest>=Date.parse(fromAt));
  if(sufficient(games))result.push({event,filter,games});
 }
 return result;
}
function sufficient(games){
 const names=new Set(games.flatMap(g=>[g.a,g.b]));
 return new Set(games.map(g=>g.pair)).size>=3&&new Set(games.map(g=>g.day)).size>=2&&
  names.size>=4&&new Set(games.flatMap(g=>g.teamIds)).size===names.size;
}
export function discoverStages(unmatched,directory,fixtures,now,index,direct){
 const maps=index.rows.map(r=>({
  mapId:r.match_id,startedAt:new Date(r.start_time*1000).toISOString(),id:r.leagueid,name:r.league_name,tier:r.tier,
  sides:['radiant','dire'].map(s=>({externalTeamId:r[s+'_team_id'],name:r[s+'_name']}))
 }));
 const result=[];
 for(const {event,filter,games} of pairCandidates(unmatched,fixtures,now,index.fromAt)){
  const hits=[];
  // Count every indexed map before requesting any page of players. A missing
  // account or pagination must not turn four maps into an admissible BO3.
  const accepted=filter.select(maps,g=>{
   if(!games.includes(g))return false;
   hits.push(g);
   return true;
  });
  if(!sufficient(hits)||hits.length*2<games.length)continue;
  if(new Set(accepted.flatMap(m=>m.sides.map(s=>s.externalTeamId))).size!==new Set(hits.flatMap(g=>g.teamIds)).size)continue;
  const id=accepted[0].id;
  const options=directory.filter(l=>l.leagueid===id);
  if(options.length!==1||direct.some(s=>s.id===id))continue;
  const [{name,tier}]=options;
  if(!name||tier!=='professional'||accepted.some(m=>m.id!==id||m.name!==name||m.tier!==tier))continue;
  const allowed=new Map(accepted.sort((a,b)=>b.startedAt.localeCompare(a.startedAt)||b.mapId.localeCompare(a.mapId))
   .slice(0,100).map(m=>[m.mapId,m]));
  result.push({...event,id,name,allowed,series:hits.length});
 }
 return result.filter(a=>result.every(b=>a.id!==b.id||a.seasonId===b.seasonId));
}

function consistent(allowed,map){
 const row=allowed.get(map.mapId);
 return row?.startedAt===map.startedAt&&map.sides.every((s,i)=>s.externalTeamId===row.sides[i].externalTeamId&&
  teamKey(s.name)===teamKey(row.sides[i].name));
}

async function lookupPairs(tx,client,now,unmatched,directory,direct){
 if(!unmatched.length)return {found:[]};
 const fixtures=(await sql`SELECT * FROM tournament_maps.fixtures`.execute(tx)).rows;
 const fromAt=new Date(+now-10*24*hour).toISOString();
 if(!pairCandidates(unmatched,fixtures,now,fromAt).length)return {found:[]};
 let index=(await sql`SELECT pair_index FROM tournament_maps.directory`.execute(tx)).rows[0].pair_index;
 if(Date.parse(index?.retryAt)>+now)return {found:[],waiting:true};
 if(!index||!(Date.parse(index.checkedAt)>+now-4*hour&&Date.parse(index.checkedAt)<=+now)){
  try{
   const {data,source,rawBody}=await client.getTournamentPairIndex(fromAt,now.toISOString());
   assert(hash(rawBody)===source.payloadSha256);
   index={fromAt,checkedAt:source.fetchedAt,sha256:source.payloadSha256,rows:data.rows};
  }catch(e){
   const delay=Math.max(90*60000,Number.isFinite(e.retryAfterMs)?e.retryAfterMs:0);
   index={retryAt:new Date(Date.now()+delay).toISOString()};
  }
  await sql`UPDATE tournament_maps.directory SET pair_index=${JSON.stringify(index)}::jsonb`.execute(tx);
  if(index.retryAt)return {found:[],failed:true};
 }
 return {found:discoverStages(unmatched,directory,fixtures,now,index,direct)};
}

export function project(observation,leagueId,known,cutoff,allowed){
 const {data:{rows},source,rawBody}=observation;
 assert(hash(rawBody)===source.payloadSha256&&source.endpoint.startsWith('/explorer?'));
 const groups=new Map();
 for(const r of rows){
  assert(r.leagueid===leagueId&&!known.includes(r.match_id)&&r.radiant_team_id!==r.dire_team_id);
  assert(r.start_time*1000<+cutoff&&r.start_time*1000>=+cutoff-30*24*hour-999);
  if(!groups.has(r.match_id))groups.set(r.match_id,[]);
  groups.get(r.match_id).push(r);
 }
 if(allowed)assert(allowed.length<=100&&[...groups.keys()].every(id=>allowed.includes(id)));
 else assert(groups.size<=50);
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
  const unmatched=[];
  const direct=resolveStages(stages,directory,now,unmatched);
  const {found:discovered,failed,waiting}=await lookupPairs(tx,client,now,unmatched,directory,direct);
  const matches=[...direct,...discovered];
  for(const s of matches)await sql`INSERT INTO tournament_maps.selection(stage,league,edition,league_id,season_id,allowed_ids)
   VALUES(${s.stage},${s.league},${s.edition},${s.id},${s.seasonId},${s.allowed?[...s.allowed.keys()]:null})`.execute(tx);
  const summary={stages:stages.length,matched:matches.length,leagues:new Set(matches.map(s=>s.id)).size,
   discovered:discovered.map(s=>({stage:s.stage,league:s.id,series:s.series,maps:s.allowed.size}))};
  if(failed)return {status:'deferred',reason:'pair_index_unavailable',...summary};
  if(waiting)summary.pairIndex='deferred';
  if(client.requestsUsed>=2)return {status:'indexed',...summary,requests:client.requestsUsed};
  // Rotate across events. A fresh event must not occupy the entire shared quota.
  const due=(await sql`SELECT DISTINCT s.league_id::text id,c.checked,c.body,c.digest
   FROM tournament_maps.selection s LEFT JOIN tournament_maps.cache c
   ON c.league_id=s.league_id AND c.season_id IS NOT DISTINCT FROM s.season_id
   LEFT JOIN tournament_maps.retry r ON r.league_id=s.league_id
   WHERE (c.checked IS NULL OR c.checked<=now()-interval '55 minutes') AND (r.after_at IS NULL OR r.after_at<=now())
   AND (s.allowed_ids IS NULL OR c.checked IS NULL OR c.checked<=now()-interval '4 hours'
     OR NOT (s.allowed_ids @> ARRAY(SELECT m->>'mapId' FROM jsonb_array_elements(c.body::jsonb->'maps') m)
      AND s.allowed_ids <@ ARRAY(SELECT m->>'mapId' FROM jsonb_array_elements(c.body::jsonb->'maps') m)))
   ORDER BY c.checked NULLS FIRST,id LIMIT 1`.execute(tx)).rows[0];
  if(!due)return {status:'idle',...summary};
  const league=matches.find(s=>s.id===due.id);
  const filter=league.seasonId?seasonFilter(league,(await sql`SELECT * FROM tournament_maps.fixtures
    WHERE league_key=${league.league_key}`.execute(tx)).rows,now):null;
  if(league.seasonId&&!filter){
   await sql`INSERT INTO tournament_maps.retry VALUES(${league.id},now()+interval '55 minutes')
     ON CONFLICT(league_id) DO UPDATE SET after_at=excluded.after_at`.execute(tx);
   await sql`DELETE FROM tournament_maps.selection WHERE league_id=${league.id}`.execute(tx);
   return {status:'awaiting_fixtures',league:league.id};
  }
  const base={leagueId:league.id,leagueName:league.name,tournamentId:league.stage};
  let previous=[];
  if(due.body){
   assert(hash(due.body)===due.digest);
   const cached=TournamentMapListSchema.parse({...JSON.parse(due.body),tournamentId:league.stage});
   assert(cached.leagueId===due.id&&cached.checkedAt===due.checked.toISOString());
   if(cached.leagueName===league.name)previous=cached.maps.filter(m=>Date.parse(m.startedAt)>+now-30*24*hour);
  }
  const known=previous.filter(m=>m.sides.every(s=>s.players)||+now-Date.parse(m.source.fetchedAt)<6*hour).map(m=>m.mapId);
  let observation,scanned=0;
  const added=[];
  try{
   const allowed=league.allowed?[...league.allowed.keys()]:undefined;
   observation=await client.getTournamentMapRosters(league.id,known,now.toISOString(),filter?.fromAt,allowed);
   const first=project(observation,league.id,known,now,allowed);
   scanned=first.scanned;
   added.push(...first.maps);
   // Only unscoped annual leagues paginate. Indexed leagues fit in one request.
   // Exclude every scanned ID, including any rows with a hidden account.
   if(filter&&!allowed&&first.scanned===50&&known.length<=50&&client.requestsUsed===1){
    const seen=[...new Set([...known,...observation.data.rows.map(r=>r.match_id)])];
    const next=await client.getTournamentMapRosters(league.id,seen,now.toISOString(),filter.fromAt);
    const second=project(next,league.id,seen,now);
    scanned+=second.scanned;
    added.push(...second.maps);
    observation=next;
   }
  }catch(e){
   // Keep the last good receipt and give other leagues a turn, even on a bad response.
   const delay=Math.max(90*60000,Number.isFinite(e.retryAfterMs)?e.retryAfterMs:0);
   await sql`INSERT INTO tournament_maps.retry VALUES(${league.id},clock_timestamp()+${delay}*interval '1 millisecond')
     ON CONFLICT(league_id) DO UPDATE SET after_at=excluded.after_at`.execute(tx);
   return {status:'deferred',league:league.id,reason:/^source_[a-z_]+$/.test(e.code??'')?e.code:'invalid_data_or_quota'};
  }
  const byId=new Map(previous.map(m=>[m.mapId,m]));
  for(const m of added)byId.set(m.mapId,m);
  const candidates=[...byId.values()].filter(m=>!league.allowed||consistent(league.allowed,m));
  const maps=(filter?filter.select(candidates):candidates)
    .sort((a,b)=>b.startedAt.localeCompare(a.startedAt)||b.mapId.localeCompare(a.mapId)).slice(0,100);
  const checkedAt=observation.source.fetchedAt;
  const {tournamentId,...result}=TournamentMapListSchema.parse({...base,checkedAt,maps});
  const body=JSON.stringify(result);
  await sql`INSERT INTO tournament_maps.cache(league_id,checked,body,digest,season_id)
    VALUES(${league.id},${checkedAt},${body},${hash(body)},${league.seasonId})
    ON CONFLICT(league_id) DO UPDATE SET checked=excluded.checked,body=excluded.body,digest=excluded.digest,
      season_id=excluded.season_id`.execute(tx);
  return {status:'checked',...summary,league:league.id,scanned,added:maps.filter(m=>!previous.some(p=>p.mapId===m.mapId)).length,
    filtered:candidates.length-maps.length,maps:maps.length,
    fives:maps.flatMap(m=>m.sides).filter(s=>s.players).length,requests:client.requestsUsed};
 });
}
