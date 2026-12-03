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
const leafNodes=groups=>groups.flatMap(g=>[...(g.nodes??[]),...leafNodes(g.node_groups??[])]);
const nativeSlots=[0,1,2,3,4,128,129,130,131,132];

export function selectNativeSeries(candidates,nodes) {
  if(nodes.length>1)return {state:'native_series_ambiguous'};
  const [node]=nodes;
  if(!node) {
    if(candidates.length===1)return {series:candidates[0]};
    return {state:candidates.length?'native_series_ambiguous':'native_series_pending'};
  }
  if(!node.series_id)return {state:'native_series_pending'};
  const nativeSeriesId=String(node.series_id);
  const matching=candidates.filter(series=>String(series.series_id)===nativeSeriesId);
  const nodeFirstMap=node.matches?.[0]?.match_id;
  if(!matching.length)return nodeFirstMap
    ?{state:'native_series_pending',nativeSeriesId,firstMap:String(nodeFirstMap)}
    :{state:'first_map_id_pending',nativeSeriesId};
  if(matching.length>1)return {state:'native_series_ambiguous',nativeSeriesId};
  const [series]=matching;
  if(nodeFirstMap && String(nodeFirstMap)!==String(series.match_ids[0]))
    return {state:'native_first_map_conflict',nativeSeriesId,firstMapByNode:String(nodeFirstMap),firstMapBySeries:String(series.match_ids[0])};
  return {series};
}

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

function slotOrders(accounts,slots) {
  if(!accounts.length)return [[]];
  return accounts.flatMap((id,i)=>slotOrders(accounts.toSpliced(i,1),slots.slice(1))
    .map(rest=>[[slots[0],id],...rest]));
}

export function compareNativeLineup(expected,details) {
  const complete=details.filter(r=>r.detail?.complete);
  if(!complete.length)return {status:'lineup_projection_pending'};
  const hashes=new Set(complete.map(r=>r.detail.lineupSha256));
  if(hashes.size!==1 || complete.some(({detail})=>detail.radiantTeamId!==complete[0].detail.radiantTeamId ||
    detail.direTeamId!==complete[0].detail.direTeamId))return {status:'lineup_source_conflict'};
  const [{detail:projection}]=complete;
  assert.match(projection.lineupSha256,/^[a-f0-9]{64}$/);
  const expectedByTeam=new Map(expected.map(team=>[team.nativeTeamId,team.accounts]));
  assert.equal(pair([projection.radiantTeamId,projection.direTeamId]),pair([...expectedByTeam.keys()]));
  assert(expected.every(({accounts})=>accounts.length===5 && new Set(accounts).size===5));
  const captures=complete.filter(r=>Array.isArray(r.detail.lineup));
  if(!captures.length) {
    // Older receipts kept the hash of the slot-ordered accounts. Test all 5! orders on each side.
    const radiant=slotOrders(expectedByTeam.get(projection.radiantTeamId),nativeSlots.slice(0,5));
    const dire=slotOrders(expectedByTeam.get(projection.direTeamId),nativeSlots.slice(5));
    const matched=radiant.some(a=>dire.some(b=>sha(JSON.stringify([...a,...b]))===projection.lineupSha256));
    return {status:matched?'matched':'lineup_changed',verification:'archived_slot_hash'};
  }
  for(const {detail} of captures) {
    assert.deepEqual(detail.lineup.map(([slot])=>slot),nativeSlots);
    const accounts=detail.lineup.map(([,account])=>account);
    assert(accounts.every(account=>typeof account==='string' && /^[1-9]\d{0,9}$/.test(account) &&
      BigInt(account)<4294967295n) && new Set(accounts).size===10);
    assert.equal(sha(JSON.stringify(detail.lineup)),detail.lineupSha256);
  }
  const {detail}=captures[0];
  const actual=new Map([[detail.radiantTeamId,detail.lineup.slice(0,5).map(([,id])=>id)],
    [detail.direTeamId,detail.lineup.slice(5).map(([,id])=>id)]]);
  const teams=expected.map(({name,bindingId,nativeTeamId,accounts})=>{
    const played=actual.get(nativeTeamId);
    return {name,bindingId,matchingAccounts:accounts.filter(id=>played.includes(id)).length,
      expectedOnly:accounts.filter(id=>!played.includes(id)),actualOnly:played.filter(id=>!accounts.includes(id))};
  });
  return {status:teams.every(team=>team.matchingAccounts===5)?'matched':'lineup_changed',verification:'slot_accounts',teams};
}

async function load(path) {
  const bytes=await readFile(path);
  return {path,digest:sha(bytes),record:JSON.parse(bytes)};
}

async function run(directory,slot,pandaPath,bindingsPath,output,withLineups) {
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
  const startedNodes=Map.groupBy(leafNodes(grid.node_groups??[]).filter(n=>n.has_started && n.node_type===2 &&
    Date.parse(plan.windowStart)<=n.actual_time*1000 && n.actual_time*1000<Date.parse(plan.windowEnd)),
  n=>pair([n.team_id_1,n.team_id_2]));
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
  const detailNames=(await readdir(directory)).filter(name=>{
    const match=/^detail-(\d+)-\d+-(openDota|stratz)\.json$/.exec(name);
    return match && (!withLineups || Number(match[1])<=Number(slot));
  }).sort();
  const details=await Promise.all(detailNames.map(name=>load(join(directory,name))));
  for(const {record} of details) assert.equal(record.planSha,planPin[1]);
  const rows=features.rows.map(meeting=>{
    const clock=clocks.get(meeting.meeting),teams=clock.teams.map(t=>mapping.get(t));
    assert(teams.every(Boolean));
    const known=meeting.first.bindings.map(id=>bindings.record.find(b=>b.id===id)?.providerTeamId);
    assert.equal(pair(clock.teams),pair(known),'pair and saved bindings differ');
    const candidates=seriesByPair.get(pair(teams))??[];
    const selection=selectNativeSeries(candidates,startedNodes.get(pair(teams))??[]);
    const base={meeting:meeting.meeting,teams:meeting.teams,pandaFirstAt:clock.firstMapAt};
    if(!selection.series){
      if(!withLineups && selection.state==='first_map_id_pending')return {...base,state:'native_series_pending'};
      return {...base,...selection};
    }
    const {series}=selection;
    const nativeSeriesId=String(series.series_id);
    const joined=corroborateNativeClock(teams,series,details,graph.record.fetchedAt);
    if(joined.state!=='corroborated')return {...base,nativeSeriesId,...joined,
      ...(withLineups?{firstMap:String(series.match_ids[0])}:{})};
    const delta=clock.firstMapAt===null?null:Date.parse(clock.firstMapAt)-Date.parse(joined.firstAt);
    const cutoff=delta!==null && delta<0?clock.firstMapAt:joined.firstAt;
    assert(evidenceMicros(cutoff)<evidenceMicros(graph.record.fetchedAt));
    const coverage=assessClock({meeting,clock:{...clock,firstMapAt:cutoff},prior:[],bindings:bindings.record,
      fetchedAt:graph.record.fetchedAt});
    if(!withLineups)return {...base,nativeSeriesId,...joined,pandaMinusNativeMs:delta,cutoff,coverage};
    const namesByTeam=new Map(known.map((id,i)=>[id,meeting.teams[i]]));
    const expected=coverage.bindingIds?.map((id,i)=>{
      const binding=bindings.record.find(b=>b.id===id);
      if(!binding?.usable || binding.players?.length!==5)return null;
      const name=namesByTeam.get(clock.teams[i]);
      return {name,bindingId:id,nativeTeamId:teams[i],accounts:binding.players.map(p=>p.accountId)};
    });
    const lineup=expected?.length===2 && expected.every(Boolean)?compareNativeLineup(expected,details
      .filter(r=>r.record.mapId===joined.firstMap).map(r=>r.record)):{status:'saved_lineup_unavailable'};
    return {...base,nativeSeriesId,...joined,pandaMinusNativeMs:delta,cutoff,coverage,lineup};
  });
  const report={format:withLineups?'dl30-round2-native-lineups-v1':'dl30-round2-native-clocks-v1',graphFetchedAt:graph.record.fetchedAt,
    inputs:{links:linksPin,features:featuresPin,plan:planPin,graph:[graph.path,graph.digest],
      valveBodySha256:graph.record.bodySha256,panda:[panda.path,panda.digest],bindings:[bindings.path,bindings.digest]},rows};
  const body=JSON.stringify(report,null,2)+'\n';
  await writeFile(output,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(rows.map(r=>[r.meeting,r.state,r.pandaMinusNativeMs,r.coverage?.status])));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2);
  assert(args.length===5 || args.length===6 && args[5]==='--lineups',
    'expected JOURNAL GRAPH_SLOT PANDA_TIMES BINDINGS NEW_REPORT [--lineups]');
  await run(...args);
}
