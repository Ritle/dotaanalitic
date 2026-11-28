import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const archivePin=['.tools/bo5-inventory-20261128/s3-09-bo5-archive-20261128.json',
  '109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'];
const ti24Pin=['.tools/s1-08-bo2-valve-league.json','7e11bc0e168dc0fe3f783938c4a0b9af8d8a64548ded2dbc8a4c5c452df44b09'];
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
async function load([file,digest]) {
  const bytes=await readFile(file);
  assert.equal(sha(bytes),digest,file);
  return JSON.parse(bytes);
}
const same=(a,b)=>a.length===b.length && a.toSorted().every((v,i)=>v===b.toSorted()[i]);
const time=s=>new Date(s*1000).toISOString();

// Follow only bracket links. The target's team names, score and winner play no role.
export function routes(nodes,series) {
  const targets=nodes.filter(n=>String(n.series)===series);
  const target=targets.length===1?targets[0]:null;
  if(!target) return {status:'target_node_missing'};
  if(target.type!==3 || target.win || target.loss || target.parents.length!==2) return {status:'unclassified_path'};
  const parents=nodes.filter(n=>target.parents.includes(n.node));
  if(parents.length!==2 || parents.some(n=>n.win!==target.node) ||
      nodes.some(n=>n.loss===target.node || (n.win===target.node && !target.parents.includes(n.node))))
    return {status:'unclassified_path'};
  const upper=parents.find(n=>n.loss && parents.some(p=>p.node===n.loss));
  if(!upper) return {status:'unclassified_path'};
  const lower=parents.find(n=>n!==upper);
  if(lower.loss || !lower.parents.includes(upper.node) || !upper.series || !lower.series || upper.series===lower.series)
    return {status:'unclassified_path'};
  return {status:'double_elimination',upper:String(upper.series),lower:String(lower.series)};
}

export function completeClocks(info,league,clocks) {
  if(!info?.maps.length || new Set(info.maps).size!==info.maps.length) return null;
  const maps=info.maps.map(id=>clocks.get(id));
  if(maps.some(m=>!m || String(m.leagueid)!==league || m.series_id!==info.seriesId || m.series_type!==info.type))
    return null;
  const intervals=maps.map(m=>({start:Number(m.start_time),duration:m.duration})).sort((a,b)=>a.start-b.start);
  if(intervals.some(({start,duration},i)=>!Number.isSafeInteger(start) || start<=0 ||
    !Number.isSafeInteger(duration) || duration<=0 || (i>0 && intervals[i-1].start+intervals[i-1].duration>start)))
    return null;
  const last=intervals.at(-1);
  return {start:intervals[0].start,end:last.start+last.duration};
}

function project(raw) {
  assert.equal(String(raw.info.league_id),'16935');
  const nodes=[];
  function visit(g) {
    for(const n of g.nodes) nodes.push({node:n.node_id,series:n.series_id,type:n.node_type,win:n.winning_node_id,
      loss:n.losing_node_id,parents:[n.incoming_node_id_1,n.incoming_node_id_2]});
    g.node_groups.forEach(visit);
  }
  raw.node_groups.forEach(visit);
  return nodes;
}

export function check(target,source) {
  const row={year:target.year,edition:target.name,league:target.leagueId,series:target.openDotaSeriesId};
  const series=target.openDotaSeriesId;
  if(!series || !target.valveList) return {...row,status:'final_membership_unresolved'};
  const find=id=>source.grid.infos.find(info=>info.seriesId===id);
  const info=find(series);
  if(!info || info.type!==2 || !same(info.maps,target.mapIds)) return {...row,status:'final_membership_unresolved'};
  const cutoff=completeClocks(info,target.leagueId,source.clocks);
  const graph={...row,finalStart:cutoff?time(cutoff.start):null};
  if(!source.nodes) return {...graph,status:'edges_not_saved'};
  const route=routes(source.nodes,series);
  if(route.status!=='double_elimination') return {...graph,status:route.status};
  const intervals=Object.fromEntries(['upper','lower'].map(k=>{
    const previous=find(route[k]);
    const nodes=source.grid.nodes.filter(n=>n.seriesId===route[k]);
    const complete=previous && nodes.length===1 && nodes[0].started && nodes[0].completed &&
      same(nodes[0].maps,previous.maps);
    const c=complete?completeClocks(previous,target.leagueId,source.clocks):null;
    return [k,{series:route[k],endedAt:c?time(c.end):null,seconds:c && cutoff?cutoff.start-c.end:null}];
  }));
  if(!cutoff || Object.values(intervals).some(v=>v.seconds===null))
    return {...graph,...intervals,status:'missing_clocks'};
  assert(intervals.upper.seconds>0 && intervals.lower.seconds>0,'feeder ends during or after final');
  const lower=completeClocks(find(route.lower),target.leagueId,source.clocks);
  const differenceSeconds=intervals.upper.seconds-intervals.lower.seconds;
  assert(Date.parse(intervals.upper.endedAt)/1000<=lower.start && differenceSeconds>0,'inconsistent dependent rounds');
  return {...graph,...intervals,differenceSeconds,status:'verified'};
}

async function run() {
  const archive=await load(archivePin);
  const base='.tools/s3-09-bo3-';
  const paths=[...['2020-calendar-input','2021-calendar-input','2022-schedule-input','earlier-elo-input','2024-screen-input']
    .map(name=>base+name+'.json'),'.tools/s3-09-liquipedia-tier-list-crosscheck.json'];
  const pins=paths.map(p=>[p,archive.inputs[p]]);
  const [old20,old21,old22,old23,old24,cross22,raw24]=await Promise.all([...pins,ti24Pin].map(load));
  const sources=new Map();
  function add(edition,grid,metadata,nodes) {
    const league=String(edition);
    assert(grid && !sources.has(league));
    const rows=metadata.rows.filter(m=>String(m.leagueid)===league);
    const clocks=new Map(rows.map(m=>[m.match_id,m]));
    assert.equal(clocks.size,rows.length);
    sources.set(league,{grid,clocks,nodes});
  }
  for(const old of [old20,old21]) for(const e of old.editions)
    add(e.leagueId,e.native.grid,old.maps,e.native.nodes);
  for(const g of cross22.grids) {
    const league=new URL(g.url).searchParams.get('league_id');
    add(league,g.grid,cross22.metadata,old22.brackets[league]?.nodes);
  }
  for(const g of old23.grids) add(g.leagueId,g.grid,old23.metadata);
  for(const e of old24.editions)
    add(e.leagueId,e.valve.grid,old24.openDota,String(e.leagueId)==='16935'?project(raw24):undefined);
  const targets=archive.meetings.filter(m=>m.playedBeforeCutoff && m.stage==='Playoffs' && ['final','grand_final'].includes(m.round));
  assert.equal(targets.length,30);
  const rows=targets.map(t=>check(t,sources.get(t.leagueId)));
  const counts=group=>Object.fromEntries([...Map.groupBy(group,r=>r.status)].map(([k,v])=>[k,v.length]));
  return {format:'bo5-historical-rest-v1',purpose:'archive_timing_only',registration:'5f7da3d',
    inputs:[archivePin,...pins,ti24Pin],summary:counts(rows),
    byYear:Object.fromEntries([...Map.groupBy(rows,r=>r.year)].map(([k,v])=>[k,counts(v)])),rows};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
