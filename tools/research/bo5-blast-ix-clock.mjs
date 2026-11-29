import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {DurablePandaScoreBudget,PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {requestSource} from './capture-winter-bo3-catalogues.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';
import {upcomingBo5Node} from './bo5-finalist-routes.mjs';
import {sameIds} from './bo5-map-inventory.mjs';

const archive=['.tools/s3-09-bo5-prestart-sources.json','9d5708ada9c8f804ab0c14bab1b6fe9a0e7d301cadda282be21345aa15f78ff3'];
const parent=['.tools/s309-bo5-bound-map-clocks-r1.json','18ef6d95775c985ca873807567662b12aa4eb334483dc148ba756375c948068c'];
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
function gridCandidate(scope,grid){
  const n=grid.node;
  if(grid.league!==scope.league || n?.id!==scope.node || !routesMatch(scope.feeders,n.feeders))return null;
  if(!n.started || !id(n.series) || !n.maps?.length || !n.maps.every(id) || !unique(n.maps))return null;
  if(grid.finals.length!==1)return null;
  const s=grid.finals[0];
  if(s.id!==n.series || !s.maps.length || s.maps.length>5 || s.maps.length!==n.maps.length ||
    !s.maps.every((m,i)=>m===n.maps[i]))return null;
  return s;
}

async function capture(){
  const {blastGrid:scope}=await pinned(...archive);
  assert(process.env.PANDASCORE_API_TOKEN && process.env.DATABASE_URL);
  const db=createDatabase(process.env.DATABASE_URL);
  try{
    const pandaUrl='https://api.pandascore.co/matches/'+scope.fixture.matchId;
    const valveUrl='https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+scope.league+'&delay_seconds=0';
    const sources={};
    async function source(key,url,headers,budget,project){
      const raw=await requestSource(url,fetch,headers,budget);
      sources[key]={url,fetchedAt:raw.fetchedAt,rawSha:sha(raw.bytes)};
      return project(JSON.parse(raw.bytes));
    }
    const panda=await source('panda',pandaUrl,{Authorization:'Bearer '+process.env.PANDASCORE_API_TOKEN},
      new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db)),projectPanda);
    const grid=await source('valve',valveUrl,{},undefined,projectGrid);
    const candidate=gridCandidate(scope,grid);
    let maps=[];
    if(candidate && !pandaIssue(scope.fixture,panda)){
      const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
        daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
      const receipt=await requestExplorer(seriesQuery(scope.league,candidate.id),budget);
      sources.openDota={query:receipt.query,fetchedAt:receipt.fetchedAt,rawSha:receipt.sha256};
      maps=JSON.parse(receipt.body).rows;
    }
    return {format:'bo5-blast-ix-first-map-input-v1',archiveSha:archive[1],sources,panda,grid,maps};
  }finally{await db.destroy();}
}

function pandaIssue(fixture,panda){
  if(panda.match!==fixture.matchId || panda.stage!==fixture.stageId || panda.edition!==fixture.editionId ||
    panda.format!==5 || !/^grand final\b/i.test(panda.title))return 'fixture_scope_conflict';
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

export function extendCatalogue(catalogue,scope,result,digest){
  assert.equal(result.status,'verified','a verified first map is required');
  assert.equal(catalogue.format,'bo5-bound-map-clocks-v1');
  assert.equal(result.matchId,scope.fixture.matchId);
  const matches=catalogue.rows.filter(r=>r.matchId===result.matchId);
  assert.equal(matches.length,1);
  const row=matches[0];
  assert(row.stage===result.stage && row.firstMap===null && row.firstMapAt===null && row.nativeSeries===null &&
    (row.nativeLeague===null || row.nativeLeague===result.nativeLeague) && row.teams.every(t=>result.teams.includes(t)));
  assert(!catalogue.rows.some(r=>r.firstMap===result.firstMap || r.nativeSeries===result.nativeSeries),'duplicate native binding');
  const updated={...row,teams:result.teams,firstMap:result.firstMap,firstMapAt:result.firstMapAt,
    nativeSeries:result.nativeSeries,nativeLeague:result.nativeLeague};
  return {...catalogue,inputs:{...catalogue.inputs,blastIx:{parentSha:parent[1],evidenceSha:digest}},
    rows:catalogue.rows.map(r=>r===row?updated:r)};
}

async function main(){
  const [mode,out,input,digest,...rest]=process.argv.slice(2);
  assert(out && !rest.length);
  let data;
  if(mode==='capture'){assert(!input && !digest);data=await capture();}
  else{
    assert(input && /^[a-f0-9]{64}$/.test(digest) && ['review','catalogue','prior-grid'].includes(mode));
    if(mode==='prior-grid'){
      const {blastGrid:scope}=await pinned(...archive);
      assert.equal(digest,scope.bracketSha);
      const grid=projectGrid(await pinned(input,digest));
      const candidate=gridCandidate(scope,grid);
      data={format:'bo5-blast-ix-prior-grid-v1',archiveSha:archive[1],inputSha:digest,
        fetchedAt:scope.bracketFetched,matchId:scope.fixture.matchId,node:grid.node?.id??null,
        started:grid.node?.started??null,listedMaps:grid.node?.maps??[],status:candidate?'candidate':'unavailable',
        reason:candidate?null:'native_final_missing_or_inconsistent'};
    }else{
      const [{blastGrid:scope},evidence]=await Promise.all([pinned(...archive),pinned(input,digest)]);
      assert(evidence.format==='bo5-blast-ix-first-map-input-v1' && evidence.archiveSha===archive[1]);
      assert.equal(evidence.sources.panda.url,'https://api.pandascore.co/matches/'+scope.fixture.matchId);
      assert.equal(evidence.sources.valve.url,'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+scope.league+'&delay_seconds=0');
      for(const receipt of Object.values(evidence.sources)){
        assert(/^[a-f0-9]{64}$/.test(receipt.rawSha) && Number.isFinite(Date.parse(receipt.fetchedAt)));
      }
      if(evidence.sources.openDota)assert.equal(evidence.sources.openDota.query,seriesQuery(scope.league,evidence.grid.node.series));
      const result=review(scope,evidence);
      data=mode==='review'?{format:'bo5-blast-ix-first-map-review-v1',inputSha:digest,archiveSha:archive[1],...result}:
        extendCatalogue(await pinned(...parent),scope,result,digest);
    }
  }
  const bytes=JSON.stringify(data,null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});console.log(sha(bytes));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main();
