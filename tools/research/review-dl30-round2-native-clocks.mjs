import assert from 'node:assert/strict';
import {readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {assessClock} from './review-dl30-round2-clock-coverage.mjs';

const linksPin=['.tools/dl30-stage-team-links-20261203-r2.json','62e9a722cc948cb3ad5a9232f9deaa8ca7e4b8b47ab50f39f90f9216e1f96a81'];
const planPin=['tools/research/dl30-parallel-timing-plan.json','5b0e81e8b5aa824f476fe7532de0698f3f3e52018f8408c95b62376fc3cb8e8e'];
const featuresPin=['.tools/dl30-round2-input-audit-r2.json','934f17e507ca0bc1d3f5ee857b46729ac633f65bc89c78922a69153e1d8b1ec1'];
const pair=ids=>ids.map(String).sort().join('/');

export function corroborateNativeClock(teams,series,details,graphAt) {
  const firstMap=String(series.match_ids[0]);
  const firstAt=new Date(series.start_time*1000).toISOString();
  const matched=details.filter(({record})=>record.mapId===firstMap && record.detail?.complete);
  if(!matched.length) return {state:'first_map_detail_pending'};
  if(matched.some(({record:r})=>r.detail.startedAt!==firstAt ||
    pair([r.detail.radiantTeamId,r.detail.direTeamId])!==pair(teams) ||
    evidenceMicros(firstAt)>=evidenceMicros(r.fetchedAt))) return {state:'native_clock_conflict'};
  assert(evidenceMicros(firstAt)<evidenceMicros(graphAt));
  return {state:'corroborated',firstAt,firstMap,sources:matched.map(({record,path,digest})=>({
    provider:record.source,fetchedAt:record.fetchedAt,receipt:[path,digest],sourceSha256:record.bodySha256
  }))};
}

async function load(path) {
  const bytes=await readFile(path);
  return {path,digest:sha(bytes),record:JSON.parse(bytes)};
}

async function run(directory,slot,pandaPath,bindingsPath,output) {
  assert(/^\.tools[/\\][a-z0-9-]+$/.test(directory) && /^\d+$/.test(slot));
  const [links,plan,features,graph,panda,bindings]=await Promise.all([
    pinned(...linksPin),pinned(...planPin),pinned(...featuresPin),load(join(directory,'graph-'+slot+'.json')),
    load(pandaPath),load(bindingsPath)
  ]);
  assert.equal(links.leagueId,plan.leagueId);
  assert.equal(graph.record.planSha,planPin[1]);
  assert.equal(graph.record.httpStatus,200);
  assert.match(graph.record.bodySha256,/^[a-f0-9]{64}$/);
  const grid=await pinned(join(directory,graph.record.bodySha256+'.body'),graph.record.bodySha256);
  assert.equal(String(grid.info.league_id),plan.leagueId);
  const seriesByPair=Map.groupBy(grid.series_infos.filter(s=>s.series_type===1 && s.match_ids?.length>0 &&
    Date.parse(plan.windowStart)<=s.start_time*1000 && s.start_time*1000<Date.parse(plan.windowEnd)),
  s=>pair([s.team_id_1,s.team_id_2]));
  const mapping=new Map();
  for(const {id,native} of [
    ...links.matched.flatMap(m=>m.teams.map(t=>({id:t.panda,native:t.native}))),...links.playtimeReview.teams
  ]) {
    assert(!mapping.has(id) || mapping.get(id)===native,'team mapping conflict');
    mapping.set(id,native);
  }
  assert.equal(mapping.size,24,'team mapping incomplete');
  assert.equal(new Set(mapping.values()).size,mapping.size);
  const clocks=new Map(panda.record.rows.map(r=>[r.id,r]));
  assert.equal(panda.record.format,'dl30-round2-starts-v1');
  assert.equal(clocks.size,12);
  const details=await Promise.all((await readdir(directory)).filter(n=>/^detail-\d+-\d+-(openDota|stratz)\.json$/.test(n)).sort()
    .map(name=>load(join(directory,name))));
  for(const {record} of details) assert.equal(record.planSha,planPin[1]);
  const rows=features.rows.map(meeting=>{
    const clock=clocks.get(meeting.meeting),teams=clock.teams.map(t=>mapping.get(t));
    assert(teams.every(Boolean));
    const known=meeting.first.bindings.map(id=>bindings.record.find(b=>b.id===id)?.providerTeamId);
    assert.equal(pair(clock.teams),pair(known),'pair and saved bindings differ');
    const series=seriesByPair.get(pair(teams))??[];
    const base={meeting:meeting.meeting,teams:meeting.teams,pandaFirstAt:clock.firstMapAt};
    if(series.length!==1) return {...base,state:series.length?'native_series_ambiguous':'native_series_pending'};
    const joined=corroborateNativeClock(teams,series[0],details,graph.record.fetchedAt);
    if(joined.state!=='corroborated') return {...base,nativeSeriesId:String(series[0].series_id),...joined};
    const delta=clock.firstMapAt===null?null:Date.parse(clock.firstMapAt)-Date.parse(joined.firstAt);
    const cutoff=delta!==null && delta<0?clock.firstMapAt:joined.firstAt;
    assert(evidenceMicros(cutoff)<evidenceMicros(graph.record.fetchedAt));
    const coverage=assessClock({meeting,clock:{...clock,firstMapAt:cutoff},prior:[],bindings:bindings.record,
      fetchedAt:graph.record.fetchedAt});
    return {...base,nativeSeriesId:String(series[0].series_id),...joined,pandaMinusNativeMs:delta,cutoff,coverage};
  });
  const report={format:'dl30-round2-native-clocks-v1',graphFetchedAt:graph.record.fetchedAt,
    inputs:{links:linksPin,features:featuresPin,plan:planPin,graph:[graph.path,graph.digest],
      valveBodySha256:graph.record.bodySha256,panda:[panda.path,panda.digest],bindings:[bindings.path,bindings.digest]},rows};
  const body=JSON.stringify(report,null,2)+'\n';
  await writeFile(output,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(rows.map(r=>[r.meeting,r.state,r.pandaMinusNativeMs,r.coverage?.status])));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2);
  assert.equal(args.length,5,'expected JOURNAL GRAPH_SLOT PANDA_TIMES BINDINGS NEW_REPORT');
  await run(...args);
}
