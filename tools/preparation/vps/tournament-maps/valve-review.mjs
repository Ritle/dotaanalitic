// Diagnostic only. Do not write to tournament_maps or treat the result as pro evidence.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {MapSteam32Schema,PlayerSlotSchema,ValveRosterListSchema} from '../../../../packages/contracts/dist/index.js';
import {leagueMapOriginal,leagueRosterOriginal,verifyValveMapParticipants} from '../../../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {ArchiveEvidenceClient} from '../../../../packages/ingestion/dist/valve/archive-client.js';
import {seasonFilter} from './cycle.mjs';

const {z}=createRequire(new URL('../../../../packages/ingestion/package.json',import.meta.url))('zod');
const id=z.string().regex(/^[1-9]\d{0,18}$/);
const time=z.iso.datetime({precision:3});
const sha=z.string().regex(/^[0-9a-f]{64}$/);
const name=z.string().trim().min(1).max(256);
const stamp=z.iso.datetime({offset:true});
const scheduleRows=z.array(z.object({
 fixture:id,league_key:id,edition_id:id,league:name,edition:name,
 first_id:id,first_name:name,second_id:id,second_name:name,format:z.string(),
 scheduled:stamp,fetched_at:stamp
})).min(1).max(10000);
const receipt=z.object({
 policyVersion:z.literal('valve-map-participants-v1'),scope:z.literal('retrospective_map_participation'),
 matchId:id,leagueId:id,startedAt:time,radiantTeamId:id,direTeamId:id,
 players:z.array(z.object({playerSlot:PlayerSlotSchema,accountId:MapSteam32Schema,teamNumber:z.union([z.literal(0),z.literal(1)])}).strict()).length(10),
 sourceUrl:z.string(),fetchedAt:time,payloadSha256:sha,projectionSha256:sha,
 teams:z.tuple([name,name]),heroes:z.array(z.tuple([PlayerSlotSchema,z.number().int().positive()])).length(10)
});
const series=z.object({series_id:id,team_id_1:id.nullable(),team_id_2:id.nullable(),
 start_time:z.number().int().nonnegative().max(253402300799),match_ids:z.array(id).max(20).nullish()});
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const unique=values=>new Set(values).size===values.length;
const pair=(a,b)=>[a,b].sort().join('/');

// Drop the source body (including results) before persisting a local receipt.
export function projectValveRoster({bytes,encoding,source},leagueId,mapId,requireCompleted=false){
 const proof=verifyValveMapParticipants({bytes,encoding,fetchedAt:source.fetchedAt,sourceUrl:source.url},leagueId,mapId);
 assert.equal(proof.payloadSha256,source.payloadSha256,'source_digest');
 const decoded=encoding==='gzip'?gunzipSync(bytes,{maxOutputLength:4*1024*1024}):bytes;
 const {players,tourney,duration}=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(decoded));
 if(requireCompleted)assert(Number.isSafeInteger(duration)&&duration>0&&
  Date.parse(proof.startedAt)+duration*1000<=Date.parse(source.fetchedAt),'not_completed');
 const teams=[tourney.radiant_team_name,tourney.dire_team_name];
 const heroes=players.map(p=>[p.player_slot,p.hero_id]);
 return receipt.parse({...proof,teams,heroes});
}

// A grid row may describe only part of a scheduled meeting. Never group by page or by series count.
export function projectMap(row,leagueId,game,mapId){
 const proof=receipt.parse(row);
 const {matchId,startedAt,radiantTeamId,direTeamId,players}=proof;
 assert(matchId===mapId&&proof.leagueId===leagueId&&proof.sourceUrl===leagueMapOriginal(leagueId,mapId),'map_identity');
 assert(startedAt<=proof.fetchedAt&&radiantTeamId!==direTeamId&&
  pair(radiantTeamId,direTeamId)===pair(game.team_id_1,game.team_id_2),'map_teams_or_time');
 assert.equal(digest({matchId,leagueId,startedAt,radiantTeamId,direTeamId,players}),proof.projectionSha256,'participant_digest');
 assert(unique(players.map(p=>p.accountId))&&unique(players.map(p=>p.playerSlot))&&
  players.every(p=>p.teamNumber===(p.playerSlot<128?0:1)),'player_side_or_account');
 assert(unique(proof.heroes.map(([slot])=>slot))&&unique(proof.heroes.map(([,hero])=>hero)),'hero_or_slot');
 return {mapId,startedAt,seriesId:game.series_id,
  sides:[radiantTeamId,direTeamId].map((externalTeamId,i)=>({externalTeamId,name:proof.teams[i]})),
  fetchedAt:proof.fetchedAt,payloadSha256:proof.payloadSha256};
}

function editionScope({leagueId,leagueKey,editionId,fixtures,grid}){
 [leagueId,leagueKey,editionId].forEach(value=>id.parse(value));
 assert.equal(grid.source.url,leagueRosterOriginal(leagueId),'grid_identity');
 const asOf=new Date(time.parse(grid.source.fetchedAt));
 sha.parse(grid.source.payloadSha256);
 const schedule=scheduleRows.parse(fixtures).map(f=>({...f,fetched_at:new Date(f.fetched_at)}));
 assert(unique(schedule.map(f=>f.fixture)),'duplicate_fixture');
 const target=schedule.filter(f=>f.league_key===leagueKey&&f.edition_id===editionId);
 assert(target.length,'missing_fixtures');
 const {league,edition}=target[0];
 assert(target.every(f=>f.league===league&&f.edition===edition),'conflicting_edition');
 const filter=seasonFilter({seasonId:leagueKey+'/'+editionId,league,edition},schedule,asOf);
 assert(filter,'missing_schedule');
 const inWindow=entry=>entry.start_time*1000<=+asOf&&
  filter.eligible.some(g=>entry.start_time*1000>=g.earliest&&entry.start_time*1000<g.latest);
 const games=z.array(series).max(10000).parse(grid.series).filter(inWindow);
 const ids=games.flatMap(s=>s.match_ids??[]);
 assert(unique(games.map(s=>s.series_id))&&unique(ids),'duplicate_grid_ids');
 return {target,league,edition,asOf,filter,games,ids};
}

// Screen candidate grids locally before spending any map requests. One matching
// team is a reason to investigate a league, never a confirmed fixture.
export function scanValveGrid(input,teamIds){
 const {games,ids,filter}=editionScope(input);
 const wanted=new Set(z.array(id).min(1).max(256).parse(teamIds));
 const teams=[...new Set(games.flatMap(g=>[g.team_id_1,g.team_id_2]).filter(Boolean))].sort();
 return {leagueId:input.leagueId,eligibleFixtures:filter.eligible.length,gridSeries:games.length,
  gridMaps:ids.length,teams,overlap:teams.filter(t=>wanted.has(t)),
  incomplete:games.filter(g=>!g.team_id_1||!g.team_id_2||g.team_id_1===g.team_id_2||!g.match_ids?.length).length};
}

export async function reviewValveEdition(input){
 const {leagueId,leagueKey,editionId,grid,readMap}=input;
 const {target,league,edition,asOf,filter,games,ids}=editionScope(input);
 assert(ids.length<=100&&games.every(g=>g.team_id_1&&g.team_id_2&&g.team_id_1!==g.team_id_2&&g.match_ids?.length),
  'incomplete_or_oversize_grid');
 const maps=[];
 for(const game of games){
  for(const mapId of game.match_ids){
   maps.push(projectMap(await readMap(mapId),leagueId,game,mapId));
  }
 }
 const accepted=new Set(filter.select(maps));
 const matches=[];
 for(const f of target){
  // Use only IDs which survived ambiguity and BO limits across the full schedule.
  const single=seasonFilter({seasonId:leagueKey+'/'+editionId,league,edition},[f],asOf);
  if(!single)continue;
  const rows=single.select([...accepted]).sort((a,b)=>a.startedAt.localeCompare(b.startedAt));
  if(!rows.length)continue;
  const seriesIds=[...new Set(rows.map(m=>m.seriesId))];
  const [window]=single.eligible;
  for(const seriesId of seriesIds){
   const game=games.find(g=>g.series_id===seriesId);
   assert(game.start_time*1000>=window.earliest&&game.start_time*1000<window.latest,'series_window');
   assert(rows.filter(m=>m.seriesId===seriesId).length===game.match_ids.length,'partial_or_split_valve_series');
  }
  matches.push({fixture:f.fixture,seriesIds,maps:rows});
 }
 assert.equal(matches.flatMap(g=>g.maps).length,accepted.size,'ambiguous_fixture');
 return {scope:'roster_review_only',leagueId,seasonId:leagueKey+'/'+editionId,source:{
   url:grid.source.url,fetchedAt:grid.source.fetchedAt,payloadSha256:grid.source.payloadSha256},
  eligibleFixtures:filter.eligible.length,gridSeries:games.length,gridMaps:ids.length,
  matchedFixtures:matches.length,matchedMaps:accepted.size,matches,
  excluded:maps.filter(m=>!accepted.has(m)).map(m=>m.mapId)};
}

export function reviewSides(m,proof){
 const heroes=new Map(proof.heroes);
 return m.sides.map((s,i)=>({...s,side:i===0?'radiant':'dire',
  players:proof.players.filter(p=>p.teamNumber===i).sort((a,b)=>a.playerSlot-b.playerSlot)
   .map(p=>({accountId:p.accountId,heroId:String(heroes.get(p.playerSlot)),name:null,persona:null}))}));
}

// Only the private editor needs the ten account IDs. Never put this projection
// in the public report, the OpenDota cache or a player's pro history.
export async function valveRosterList(input,stage){
 const tournamentId=id.parse(stage.stage);
 assert(stage.league_key===input.leagueKey&&stage.edition_id===input.editionId,'wrong_stage_season');
 const proofs=new Map();
 const report=await reviewValveEdition({...input,readMap:async mapId=>{
  const proof=receipt.parse(await input.readMap(mapId));
  proofs.set(mapId,proof);
  return proof;
 }});
 const target=input.fixtures.find(f=>f.league_key===input.leagueKey&&f.edition_id===input.editionId);
 assert(stage.league===target.league&&stage.edition===target.edition,'wrong_stage_title');
 if(!report.matchedMaps)return null;
 const maps=report.matches.flatMap(({fixture,maps})=>maps.map(m=>{
  const proof=proofs.get(m.mapId);
  return {mapId:m.mapId,status:'ready',startedAt:m.startedAt,
   source:{provider:'valve',scope:report.scope,leagueId:report.leagueId,fixtureId:fixture,
    seriesId:m.seriesId,fetchedAt:m.fetchedAt,payloadSha256:m.payloadSha256},
   sides:reviewSides(m,proof)};
 })).sort((a,b)=>b.startedAt.localeCompare(a.startedAt)||b.mapId.localeCompare(a.mapId));
 const {fetchedAt,payloadSha256}=report.source;
 const checkedAt=[fetchedAt,...maps.map(m=>m.source.fetchedAt)].sort().at(-1);
 return ValveRosterListSchema.parse({tournamentId,leagueId:report.leagueId,
  leagueName:target.league+' · '+target.edition,checkedAt,grid:{fetchedAt,payloadSha256},maps});
}

// League-only evidence stays outside the fixture matcher. Validate the whole
// grid before planning any detail requests, including duplicate map receipts.
export function leaguePlan(grid,{leagueId,startsAt,endsAt},now){
 id.parse(leagueId);time.parse(startsAt);time.parse(endsAt);
 assert(startsAt<endsAt&&grid.source.url===leagueRosterOriginal(leagueId),'wrong_grid');
 sha.parse(grid.source.payloadSha256);
 const fetched=Date.parse(time.parse(grid.source.fetchedAt));
 assert(fetched<=+now,'future_grid');
 const games=z.array(series).max(10000).parse(grid.series);
 assert(unique(games.map(s=>s.series_id))&&unique(games.flatMap(s=>s.match_ids??[])),'duplicate_grid_ids');
 const selected=games.filter(g=>g.start_time*1000>=Date.parse(startsAt)&&
  g.start_time*1000<Math.min(fetched,Date.parse(endsAt))&&g.match_ids?.length);
 assert(selected.every(g=>g.team_id_1&&g.team_id_2&&g.team_id_1!==g.team_id_2),'invalid_team_pair');
 const plan=selected.sort((a,b)=>b.start_time-a.start_time).flatMap(game=>game.match_ids.map(mapId=>({game,mapId})));
 assert(plan.length<=100,'oversize_grid');
 return plan;
}

// Default to offline replay. Resume a bounded capture from the first absent file.
export async function reviewFiles(leagueId,leagueKey,editionId,fixtures,folder,client){
 const cached=async (file,fetchValue)=>{
  const path=join(folder,file);
  try{return JSON.parse(await readFile(path,'utf8'));}
  catch(e){if(e.code!=='ENOENT'||!client)throw e;}
  const data=await fetchValue();
  await writeFile(path,JSON.stringify(data),{flag:'wx',mode:0o600});
  return data;
 };
 [leagueId,leagueKey,editionId].forEach(value=>id.parse(value));
 if(client)await mkdir(folder,{recursive:true,mode:0o700});
 const grid=await cached('grid.json',()=>client.getCurrentLeagueGrid(leagueId));
 return reviewValveEdition({leagueId,leagueKey,editionId,fixtures,grid,
  readMap:mapId=>cached(mapId+'.json',async()=>projectValveRoster(
    await client.getCurrentLeagueMap(leagueId,mapId),leagueId,mapId))});
}

if(process.argv[1]?.endsWith('valve-review.mjs')&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const [leagueId,leagueKey,editionId,path,folder,mode]=process.argv.slice(2);
 try{
  assert(process.argv.length===7||process.argv.length===8&&mode==='--capture','invalid_arguments');
  const client=mode==='--capture'?new ArchiveEvidenceClient({maxRequests:6}):undefined;
  const result=await reviewFiles(leagueId,leagueKey,editionId,JSON.parse(await readFile(path,'utf8')),folder,client);
  console.log(JSON.stringify(result,null,2));
 }catch(e){
  if(e.code==='archive_request_budget_exhausted')console.error('valve_review_incomplete','request_budget_exhausted');
  else console.error('valve_review_failed',e.code==='ERR_ASSERTION'?e.message.split('\n')[0]:e.code??e.name);
  if(Number.isFinite(e.retryAfterMs))console.error('retry_after_ms',e.retryAfterMs);
  process.exitCode=1;
 }
}
