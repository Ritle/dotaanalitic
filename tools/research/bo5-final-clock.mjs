import assert from 'node:assert/strict';
import {lstat,readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,PandaScoreQuotaRepository,sql} from '../../packages/db/dist/index.js';
import {DurablePandaScoreBudget,PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {requestSource,requestExplorer} from './clock-source-http.mjs';
import {upcomingBo5Node} from './bo5-finalist-routes.mjs';
import {sameIds} from './bo5-map-inventory.mjs';

const id=x=>/^[1-9]\d*$/.test(String(x)) && (typeof x==='string'||Number.isSafeInteger(x));
const nativeIds=list=>list.map(String);
const unique=ids=>new Set(ids).size===ids.length;

function projectPanda(raw){
  assert(raw.opponents.every(o=>o.type==='Team' && id(o.opponent?.id)),'invalid team reference');
  return {match:String(raw.id),edition:String(raw.serie_id),stage:String(raw.tournament_id),format:raw.number_of_games,
    title:raw.name,status:raw.status,forfeit:raw.forfeit,teams:raw.opponents.map(o=>String(o.opponent.id)),
    games:raw.games.map(g=>({position:g.position,status:g.status,forfeit:g.forfeit,begin:g.begin_at,end:g.end_at,
      direct:[g.dota_match_id,g.steam_match_id].filter(x=>x!=null).map(String)}))};
}

export function projectGrid(raw){
  const selected=Array.isArray(raw.node_groups)?upcomingBo5Node(raw):null;
  const node=selected?.target;
  return {league:String(raw.info.league_id),node:node?{id:node.node_id,series:String(node.series_id),
    started:node.has_started,teams:[node.team_id_1,node.team_id_2].map(String),maps:(node.matches??[]).map(m=>String(m.match_id)),
    feeders:selected.route.feeders.map(([n,route])=>({route,node:n.node_id}))}:null,
    finals:(raw.series_infos??[]).filter(s=>s.series_type===2).map(s=>({id:String(s.series_id),teams:[s.team_id_1,s.team_id_2].map(String),
      start:s.start_time,maps:nativeIds(s.match_ids??[])}))};
}

function seriesQuery(league,series){
  assert(id(league)&&id(series));
  return `SELECT match_id::text, series_id::text, leagueid::text, series_type, start_time, duration, radiant_team_id::text, dire_team_id::text FROM matches WHERE leagueid = ${league} AND series_id = ${series} ORDER BY start_time,match_id LIMIT 6`;
}
function routesMatch(expected,observed){
  return expected.length===2 && observed.length===2 && unique(expected.map(e=>e.route)) &&
    expected.every(e=>observed.some(o=>o.route===e.route && o.node===e.node));
}
export function gridCandidate(scope,grid){
  const n=grid.node;
  if(grid.league!==scope.league || n?.id!==scope.node || !routesMatch(scope.feeders,n.feeders))return null;
  if(!n.started || !id(n.series) || !n.maps?.length || !n.maps.every(id) || !unique(n.maps))return null;
  if(grid.finals.length!==1)return null;
  const s=grid.finals[0];
  if(s.id!==n.series || !s.maps.length || s.maps.length>5 || s.maps.length!==n.maps.length ||
    !s.maps.every((m,i)=>m===n.maps[i]))return null;
  return s;
}

export async function captureEvidence(scope,cachedGridPath,{skipUnusedGrid=false,db:workerDb,env=process.env,fetcher=fetch}={}){
  assert(env.PANDASCORE_API_TOKEN && (workerDb || env.DATABASE_URL));
  const db=workerDb??createDatabase(env.DATABASE_URL);
  try{
    const pandaUrl='https://api.pandascore.co/matches/'+scope.fixture.matchId;
    const valveUrl='https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+scope.league+'&delay_seconds=0';
    const sources={};
    async function source(key,url,headers,budget,project){
      const raw=await requestSource(url,fetcher,headers,budget);
      sources[key]={url,fetchedAt:raw.fetchedAt,rawSha:sha(raw.bytes)};
      return project(JSON.parse(raw.bytes));
    }
    const panda=await source('panda',pandaUrl,{Authorization:'Bearer '+env.PANDASCORE_API_TOKEN.trim()},
      new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db)),projectPanda);
    if(skipUnusedGrid && pandaIssue(scope.fixture,panda))return {sources,panda,grid:null,maps:[]};
    let grid;
    if(cachedGridPath){
      grid=projectGrid(await pinned(cachedGridPath,scope.gridSha));
      sources.valve={url:valveUrl,fetchedAt:scope.gridFetchedAt,rawSha:scope.gridSha};
    }else{
      grid=await source('valve',valveUrl,{},undefined,projectGrid);
    }
    const candidate=gridCandidate(scope,grid);
    let maps=[];
    if(candidate && !pandaIssue(scope.fixture,panda)){
      const budget=new PostgresProviderBudget(db,{rpm:Number(env.OPENDOTA_RPM_BUDGET??45),
        daily:Number(env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(env.OPENDOTA_MONTHLY_BUDGET??45000)});
      const receipt=await requestExplorer(seriesQuery(scope.league,candidate.id),budget,{env,fetcher});
      sources.openDota={query:receipt.query,fetchedAt:receipt.fetchedAt,rawSha:receipt.sha256};
      const response=JSON.parse(receipt.body);
      assert(response.err==null && Array.isArray(response.rows) && response.rows.length<=6,'invalid series rows');
      maps=response.rows;
    }
    return {sources,panda,grid,maps};
  }finally{if(!workerDb)await db.destroy();}
}

function pandaIssue(fixture,panda){
  if(panda.match!==fixture.matchId || panda.stage!==fixture.stageId || panda.edition!==fixture.editionId ||
    panda.format!==5 || !/^grand final\b/i.test(panda.title))return 'fixture_scope_conflict';
  if(panda.status==='not_started')return 'fixture_not_started';
  if(!['running','finished'].includes(panda.status) || panda.forfeit!==false || panda.teams.length!==2 ||
    !unique(panda.teams) || !panda.teams.every(id) || !fixture.teamIds.every(t=>panda.teams.includes(t)))
    return 'fixture_participants_unverified';
  const first=panda.games.find(g=>g.position===1);
  if(!first || !unique(panda.games.map(g=>g.position)) || first.status!=='finished' || first.forfeit!==false)
    return 'first_game_unconfirmed';
  return null;
}

export function review(scope,{panda,grid,maps,sources}){
  const unavailable=reason=>({status:'unavailable',reason,firstMap:null,firstMapAt:null});
  const issue=pandaIssue(scope.fixture,panda);
  if(issue)return unavailable(issue);
  const series=gridCandidate(scope,grid);
  if(!series)return unavailable('native_final_missing_or_inconsistent');
  if(series.teams.length!==2 || !series.teams.every(id) || !sameIds(series.teams,grid.node.teams))
    return unavailable('native_final_teams_conflict');
  const first=panda.games.find(g=>g.position===1);
  const nativeId=series.maps[0];
  if(panda.games.some(g=>g.direct.some(d=>!id(d) || (series.maps[g.position-1] && d!==series.maps[g.position-1]) ||
    (g.position!==1 && d===nativeId))))
    return unavailable('direct_game_id_conflict');
  // The query covers the whole native series. A later game can still be running or absent from OpenDota.
  if(!maps.length || maps.length>series.maps.length || !maps.every((m,i)=>m.match_id===series.maps[i] &&
    m.series_id===series.id && m.leagueid===scope.league && m.series_type===2 &&
    Number.isSafeInteger(m.start_time) && m.start_time>0 && Number.isSafeInteger(m.duration) && m.duration>0 &&
    (!i || maps[i-1].start_time+maps[i-1].duration<=m.start_time) &&
    sameIds([m.radiant_team_id,m.dire_team_id],series.teams)))return unavailable('native_map_metadata_unverified');
  const {start_time:start,duration}=maps[0],end=start+duration;
  const begin=Date.parse(first.begin)/1000,finish=Date.parse(first.end)/1000;
  if(series.start!==start || !(begin<finish && start<finish && begin<end) ||
    !(Date.parse(sources.panda.fetchedAt)>=finish*1000 && Date.parse(sources.valve.fetchedAt)>=start*1000 &&
      Date.parse(sources.openDota?.fetchedAt)>=end*1000))return unavailable('first_map_clock_conflict');
  if(maps.slice(1).some(m=>m.start_time<finish) || panda.games.some(g=>g.position!==1 && g.begin!=null &&
    !(Date.parse(g.begin)>=Math.max(end,finish)*1000)))return unavailable('ambiguous_game_interval');
  return {status:'verified',basis:'edition_unique_final_node_ordered_native_maps_and_overlapping_game_one',
    matchId:panda.match,stage:panda.stage,teams:panda.teams,nativeLeague:scope.league,nativeSeries:series.id,
    node:grid.node.id,feeders:grid.node.feeders,nativeTeams:series.teams,firstMap:nativeId,
    firstMapAt:new Date(start*1000).toISOString(),providerFirstMapAt:first.begin,providerDifferenceSeconds:begin-start,
    fixtureStatusAtFetch:panda.status,sources};
}

export function validateSources(scope,evidence){
  assert.equal(evidence.sources.panda.url,'https://api.pandascore.co/matches/'+scope.fixture.matchId);
  for(const receipt of Object.values(evidence.sources)){
    assert(/^[a-f0-9]{64}$/.test(receipt.rawSha) && Number.isFinite(Date.parse(receipt.fetchedAt)));
  }
  if(!evidence.sources.valve){
    assert(pandaIssue(scope.fixture,evidence.panda) && evidence.grid===null && evidence.maps.length===0 &&
      !evidence.sources.openDota,'missing source for playable fixture');
    return;
  }
  assert.equal(evidence.sources.valve.url,'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+scope.league+'&delay_seconds=0');
  if(evidence.sources.openDota)assert.equal(evidence.sources.openDota.query,seriesQuery(scope.league,evidence.grid.node.series));
}

const digestPattern=/^[a-f0-9]{64}$/;
export function selectScope(index,edition,match){
  assert(index.format==='bo5-final-clock-scopes-v1' && id(edition) && id(match),'invalid scope request');
  const candidates=index.scopes.filter(s=>s.fixture.matchId===match);
  assert(candidates.length===1 && candidates[0].fixture.editionId===edition,'unknown or ambiguous final in edition');
  const scope=candidates[0];
  assert(!index.scopes.some(s=>s!==scope && (s.fixture.editionId===edition ||
    (s.league===scope.league && s.node===scope.node))),'ambiguous edition or native final');
  assert(id(scope.league) && id(scope.fixture.stageId) && id(scope.node) && scope.feeders.length===2 &&
    unique(scope.feeders.map(f=>f.node)) && sameIds(scope.feeders.map(f=>f.route),['upper','lower']) &&
    scope.feeders.every(f=>id(f.node) && f.node!==scope.node) && scope.fixture.teamIds.every(id) &&
    unique(scope.fixture.teamIds) && scope.fixture.teamIds.length<=2 &&
    digestPattern.test(scope.gridSha) && digestPattern.test(scope.scheduleSha) && Number.isFinite(Date.parse(scope.gridFetchedAt)) &&
    Number.isFinite(Date.parse(scope.fixture.scheduledAt)),
    'invalid registered scope');
  return scope;
}

export async function loadClockScopes(){
  const index=JSON.parse(await readFile(new URL('./bo5-clock-scopes.json',import.meta.url),'utf8'));
  assert(index.format==='bo5-final-clock-scopes-v1' && Array.isArray(index.scopes),'invalid scope registry');
  return index.scopes.map(({fixture})=>selectScope(index,fixture.editionId,fixture.matchId));
}

export function mergeClockRows(catalogue,scope,result){
  assert(catalogue.format==='bo5-bound-map-clocks-v1' && result.status==='verified','verified map required');
  assert(result.matchId===scope.fixture.matchId && result.stage===scope.fixture.stageId && result.nativeLeague===scope.league &&
    id(result.firstMap) && id(result.nativeSeries) && result.teams.length===2 && result.teams.every(id) &&
    unique(result.teams) && scope.fixture.teamIds.every(t=>result.teams.includes(t)) &&
    Number.isFinite(Date.parse(result.firstMapAt)),'binding scope conflict');
  const previous=catalogue.rows.filter(r=>r.matchId===result.matchId);
  assert(previous.length<=1 && !catalogue.rows.some(r=>r.matchId!==result.matchId &&
    (r.firstMap===result.firstMap || r.nativeSeries===result.nativeSeries)),'duplicate binding');
  const row=previous[0]??{matchId:result.matchId,stage:result.stage,edition:scope.editionName,
    scheduled:scope.fixture.scheduledAt,teams:[],firstMap:null,firstMapAt:null,nativeLeague:null,nativeSeries:null};
  assert(row.stage===result.stage && row.teams.every(t=>result.teams.includes(t)) &&
    (row.nativeLeague===null || row.nativeLeague===result.nativeLeague),'catalogue scope conflict');
  if(row.firstMap!==null || row.firstMapAt!==null || row.nativeSeries!==null){
    assert(row.firstMap===result.firstMap && row.firstMapAt===result.firstMapAt && row.nativeSeries===result.nativeSeries &&
      row.nativeLeague===result.nativeLeague && sameIds(row.teams,result.teams),'existing clock conflict');
    return catalogue.rows;
  }
  const updated={...row,teams:result.teams,firstMap:result.firstMap,firstMapAt:result.firstMapAt,
    nativeSeries:result.nativeSeries,nativeLeague:result.nativeLeague};
  return previous.length?catalogue.rows.map(r=>r===row?updated:r):[...catalogue.rows,updated];
}

export function applyClock(catalogue,scope,result,proof){
  assert([proof.parentSha,proof.evidenceSha,proof.scopeSha].every(s=>digestPattern.test(s)),'invalid provenance');
  const rows=mergeClockRows(catalogue,scope,result);
  if(rows===catalogue.rows)return catalogue;
  const update={edition:scope.fixture.editionId,matchId:result.matchId,...proof};
  return {...catalogue,inputs:{...catalogue.inputs,clockUpdates:[...(catalogue.inputs.clockUpdates??[]),update]},rows};
}

async function exportCatalogue(connection,file,parentSha,out){
  assert(connection && digestPattern.test(parentSha),'expected database and parent catalogue SHA-256');
  const original=await readFile(file);
  assert.equal(sha(original),parentSha,'parent catalogue integrity mismatch');
  const parent=JSON.parse(original);
  assert.equal(parent.format,'bo5-bound-map-clocks-v1');
  const db=createDatabase(connection);
  let catalogue=parent;
  try{
    const {rows}=await sql`SELECT match_id::text,edition_id::text,first_map_id::text,first_map_at,
      native_series_id::text,scope_text,scope_sha,evidence_text,evidence_sha
      FROM bo5_final_clocks ORDER BY match_id`.execute(db);
    for(const row of rows){
      const {scope_text,scope_sha,evidence_text,evidence_sha}=row;
      assert(sha(scope_text)===scope_sha && sha(evidence_text)===evidence_sha,'clock record integrity mismatch');
      const scope=JSON.parse(scope_text),evidence=JSON.parse(evidence_text);
      assert(scope.fixture.editionId===row.edition_id && scope.fixture.matchId===row.match_id &&
        evidence.format==='bo5-final-clock-input-v1' && evidence.scopeSha===scope_sha,'stored scope mismatch');
      validateSources(scope,evidence);
      const clock=review(scope,evidence);
      assert(clock.status==='verified' && clock.firstMap===row.first_map_id &&
        clock.firstMapAt===row.first_map_at.toISOString() && clock.nativeSeries===row.native_series_id,'stored clock mismatch');
      catalogue=applyClock(catalogue,scope,clock,{parentSha,scopeSha:scope_sha,evidenceSha:evidence_sha});
    }
  }finally{await db.destroy();}
  const bytes=catalogue===parent?original:JSON.stringify(catalogue,null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}

async function main(){
  const [mode,out,edition,match,...args]=process.argv.slice(2);
  if(mode==='catalogue-db'){
    assert(out && edition && match && args.length===0,'expected catalogue-db OUTPUT PARENT SHA-256');
    return exportCatalogue(process.env.DATABASE_URL,edition,match,out);
  }
  assert(out && ['capture','review','catalogue'].includes(mode),'expected MODE OUTPUT EDITION MATCH');
  const index=JSON.parse(await readFile(new URL('./bo5-clock-scopes.json',import.meta.url),'utf8'));
  const scope=selectScope(index,edition,match),scopeSha=sha(JSON.stringify(scope));
  let result,originalBytes;
  if(mode==='capture'){
    assert(args.length<=1,'expected optional pinned Valve grid file');
    const exists=await lstat(out).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
    assert(!exists,'capture file already exists');
    result={format:'bo5-final-clock-input-v1',scopeSha,...await captureEvidence(scope,args[0],{skipUnusedGrid:true})};
  }else{
    const [file,evidenceSha,catalogueFile,parentSha]=args;
    assert(args.length===(mode==='review'?2:4) && digestPattern.test(evidenceSha),'expected evidence file and SHA-256');
    const evidence=await pinned(file,evidenceSha);
    // Older BLAST captures pinned the schedule archive instead of the compact scope.
    assert((evidence.format==='bo5-final-clock-input-v1' && evidence.scopeSha===scopeSha) ||
      (evidence.format==='bo5-blast-ix-first-map-input-v1' && evidence.archiveSha===scope.scheduleSha),'source scope mismatch');
    validateSources(scope,evidence);
    const checked=review(scope,evidence);
    if(mode==='review')result={format:'bo5-final-clock-review-v1',edition,match,scopeSha,evidenceSha,...checked,
      pandaFinishedGames:evidence.panda.games.filter(g=>g.status==='finished').length,
      nativeListedMaps:evidence.grid?.node?.maps.length??null,openDotaRows:evidence.maps.length};
    else{
      assert(checked.status==='verified','clock unavailable: '+checked.reason);
      assert(digestPattern.test(parentSha),'invalid parent SHA-256');
      const bytes=await readFile(catalogueFile);
      assert.equal(sha(bytes),parentSha,'parent catalogue integrity mismatch');
      const catalogue=JSON.parse(bytes);
      result=applyClock(catalogue,scope,checked,{parentSha,evidenceSha,scopeSha});
      if(result===catalogue)originalBytes=bytes;
    }
  }
  const bytes=originalBytes??JSON.stringify(result,null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});console.log(sha(bytes));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main();
