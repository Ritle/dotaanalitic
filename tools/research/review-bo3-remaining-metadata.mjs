import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {sharedExposure} from './shared-exposure.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const priorFile={path:'.tools/bo3-historical-provenance-with-holds-20261123.json',
  sha256:'3874359884c049be92849e1793d9a8a5a831f92eb9def35129fef81d7fbf2d96'};
const devFiles=[
  {path:'.tools/s309-development-inventory-r1.json',sha256:'ddb668a0f5f4c6ffaf28db15354de3a237e978ff58c87075f5fbf8209ee86c2b'},
  {path:'.tools/s309-wallachia-replayed-inventory-profiles.json',sha256:'a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'},
  {path:'.tools/s309-corpus-r2.json',sha256:'ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a'}
];
async function pinned(ref) {
  const bytes=await readFile(ref.path);
  assert.equal(sha(bytes),ref.sha256,ref.path);
  return JSON.parse(bytes);
}
function id(value) {
  assert(typeof value==='string' || Number.isSafeInteger(value));
  assert.match(String(value),/^[1-9]\d*$/);
  return String(value);
}
const overlaps=(a,b)=>a.some(x=>b.includes(x));
const sameMaps=(a,b)=>a.length===b.length && new Set(a).size===a.length && new Set(b).size===b.length && a.every(x=>b.includes(x));

// Keep identifiers and completion flags only. Never persist the source response or read winners.
export function projectGrid(body,leagueId) {
  assert.equal(id(body.info.league_id),leagueId);
  const nodes=[];
  function walk(group) {
    for(const n of group.nodes) {
      if(n.matches.length===0) continue;
      nodes.push({nodeId:id(n.node_id),seriesId:n.series_id===0?null:id(n.series_id),type:n.node_type,
        started:n.has_started===true,completed:n.is_completed===true,maps:n.matches.map(m=>id(m.match_id))});
    }
    group.node_groups.forEach(walk);
  }
  body.node_groups.forEach(walk);
  const infos=body.series_infos.map(s=>({seriesId:id(s.series_id),type:s.series_type,maps:s.match_ids.map(id)}));
  return {nodes,infos};
}
export function bindSeries(local,grid) {
  const nodes=grid.nodes.filter(row=>overlaps(row.maps,local));
  const nodeMaps=nodes.flatMap(n=>n.maps);
  const infos=grid.infos.filter(row=>overlaps(row.maps,[...local,...nodeMaps]) || nodes.some(n=>n.seriesId===row.seriesId));
  const nativeMaps=[...new Set([...local,...nodeMaps,...infos.flatMap(row=>row.maps)])];
  const issues=[];
  if(nodes.length!==1) issues.push(nodes.length?'multiple_valve_nodes':'no_valve_node');
  if(infos.length!==1) issues.push(infos.length?'multiple_valve_series':'no_valve_series');
  if(nodes.length===1 && infos.length===1) {
    const [n]=nodes,[s]=infos;
    if(!n.started || !n.completed) issues.push('node_not_completed');
    if(n.type!==2 || s.type!==1) issues.push('format_not_bo3');
    if(n.seriesId!==s.seriesId) issues.push('valve_series_disagreement');
    if(!sameMaps(local,n.maps) || !sameMaps(local,s.maps)) issues.push('map_membership_disagreement');
  }
  return {nodes,infos,nativeMaps,issues};
}
async function capture() {
  const prior=await pinned(priorFile);
  const selected=prior.editions.filter(e=>e.screen==='previous_screen' && e.candidateCount>0);
  assert.equal(selected.reduce((n,e)=>n+e.candidateSeriesIds.length,0),13);
  const batches=await Promise.all(prior.inputs.metadata.map(pinned));
  const sourceMaps=batches.flatMap(b=>b.rows);
  const registry=await sharedExposure(process.env.RESEARCH_DATABASE_URL);
  const exposure=[{source:'shared_registry',maps:new Set(registry.inventory.mapIds),series:new Set(registry.inventory.openDotaSeriesIds)}];
  for(const file of devFiles) {
    const doc=await pinned(file);
    if(doc.audit) {
      exposure.push({source:file.path,maps:new Set(doc.audit.rows.flatMap(r=>r.mapIds)),series:new Set(doc.audit.rows.map(r=>r.providerSeriesId))});
    } else {
      const localSeries=new Set(doc.source.candidates.map(m=>m.seriesId));
      exposure.push({source:file.path,maps:new Set(doc.source.candidates.map(m=>m.matchId)),series:new Set(doc.source.aliases
        .filter(a=>a.provider==='opendota' && localSeries.has(a.seriesId)).map(a=>a.providerSeriesId))});
    }
  }
  const editions=[];
  for(const entry of selected) {
    const url=new URL('https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001');
    url.search=new URLSearchParams({league_id:entry.leagueId,delay_seconds:'0'});
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(30000)});
    assert.equal(response.status,200,entry.leagueId+' HTTP '+response.status);
    const bytes=Buffer.from(await response.arrayBuffer());
    const source={url:url.href,rawSha256:sha(bytes),fetchedAt:new Date().toISOString()};
    const grid=projectGrid(JSON.parse(bytes),entry.leagueId);
    const rows=entry.candidateSeriesIds.map(seriesId=>{
      const local=sourceMaps.filter(m=>String(m.leagueid)===entry.leagueId && m.series_id===seriesId);
      assert(local.length>=2 && local.length<=3 && local.every(m=>m.series_type===1));
      const openDotaMaps=local.map(m=>m.match_id);
      const binding=bindSeries(openDotaMaps,grid);
      const exposureHits=exposure.map(s=>({source:s.source,seriesIdHit:s.series.has(seriesId),
        maps:binding.nativeMaps.filter(m=>s.maps.has(m))})).filter(s=>s.seriesIdHit || s.maps.length);
      return {seriesId,openDotaMaps,...binding,exposureHits};
    });
    editions.push({leagueId:entry.leagueId,name:entry.name,previousObservedBo3:entry.observedBo3,
      window:entry.window,source,rows});
  }
  const rows=editions.flatMap(e=>e.rows);
  return {format:'bo3-remaining-membership-metadata-v1',purpose:'historical_scope_review',priorFile,developmentInputs:devFiles,
    metadataInputs:prior.inputs.metadata,registry:{observedAt:registry.observedAt,revisions:registry.revisions},
    editions,summary:{screened:rows.length,exactMembership:rows.filter(r=>!r.issues.length).length,
      exposed:rows.filter(r=>r.exposureHits.length).length,exactWithoutCheckedExposure:rows.filter(r=>!r.issues.length&&!r.exposureHits.length).length},
    independentSeriesAdmitted:0,registrationAllowed:false,deployable:false};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'Usage: node --env-file=.env tools/research/review-bo3-remaining-metadata.mjs NEW_REPORT.json');
  const report=await capture();
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report.summary));
}
