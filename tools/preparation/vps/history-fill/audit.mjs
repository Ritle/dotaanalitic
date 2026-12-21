import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {sha} from '../../../research/research-inputs.mjs';

const validId=x=>typeof x==='string'&&/^[1-9]\d{0,18}$/.test(x);
const same=(a,b)=>a.length===b.length&&new Set(a).size===a.length&&a.every(v=>b.includes(v));
const distinct=ids=>ids.every(validId)&&new Set(ids).size===ids.length;

// Include every sibling, even if it is in another league or outside the initial time window.
export function membershipQuery(ids){
  assert(ids.length>0&&ids.length<=200&&distinct(ids));
  return `WITH seeds AS (SELECT match_id,series_id FROM matches WHERE match_id IN (${[...ids].sort().join(',')})),
members AS (SELECT match_id FROM seeds UNION SELECT match_id FROM matches WHERE series_id IN
  (SELECT DISTINCT series_id FROM seeds WHERE series_id>0))
SELECT count(*)::int AS n,json_agg(json_build_array(m.match_id::text,m.leagueid::text,m.series_id::text,
  m.start_time,m.series_type,m.radiant_team_id::text,m.dire_team_id::text,m.lobby_type,l.tier,l.name)
  ORDER BY m.match_id) AS games
FROM members JOIN matches m USING(match_id) LEFT JOIN leagues l USING(leagueid)`;
}

export function members({seeds,query,body,sha256,fetchedAt}){
  assert.equal(sha(body),sha256,'source_changed');
  assert.equal(query,membershipQuery(seeds.map(s=>s.id)),'unexpected_query');
  const {rows,rowCount,err}=JSON.parse(body);
  assert(err===null&&rowCount===1&&rows.length===1);
  const [{n,games}]=rows;
  assert(n===games.length&&distinct(games.map(g=>g[0])),'invalid_membership');
  const byId=new Map(games.map(g=>[g[0],g]));
  const series=new Set();
  for(const s of seeds){
    const row=byId.get(s.id);
    assert(row&&row[1]===s.league&&row[3]===s.start&&row[8]===s.tier,'seed_changed');
    if(validId(row[2]))series.add(row[2]);
  }
  for(const row of games){
    const [id,league,sid,start]=row;
    assert(row.length===10&&validId(league)&&(validId(sid)||sid===null||sid==='0'));
    assert(Number.isSafeInteger(start)&&start>0&&start*1000<Date.parse(fetchedAt));
    assert(series.has(sid)||seeds.some(s=>s.id===id),'unrelated_member');
  }
  return games;
}

// Concordance of observed ID sets is weaker than official completion. This report never grants access.
export function review(games,grids,registry,monitored=[]){
  const groups=Map.groupBy(games,g=>validId(g[2])?g[2]:'unbound-'+g[0]);
  const entries=grids.flatMap(g=>g.entries.map(e=>({...e,league:g.league})));
  const nodes=grids.flatMap(g=>g.nodes.map(n=>({...n,league:g.league})));
  return [...groups.values()].map(group=>{
    const [,league,series,,type,a,b]=group[0],maps=group.map(g=>g[0]).sort();
    const reasons=[];
    const hits=list=>maps.some(id=>list.includes(id));
    const matches=e=>(validId(series)&&e.series===series)||hits(e.maps);
    const infos=entries.filter(matches),bracket=nodes.filter(matches);
    if(!validId(series))reasons.push('missing_series');
    if(!distinct([a,b])||group.some(g=>g[1]!==league||g[4]!==type||g[7]!==1||g[8]!==group[0][8]||
      !['professional','premium'].includes(g[8])||!same(g.slice(5,7),[a,b])))reasons.push('metadata_conflict');
    if(![0,1,2].includes(type)||maps.length<type+1||maps.length>2*type+1)reasons.push('format_count');
    const exact=e=>e.series===series&&e.league===league&&same(maps,e.maps);
    const aligned=infos.length===1&&exact(infos[0])&&infos[0].type===type&&same([a,b],infos[0].teams);
    if(!aligned)reasons.push('valve_mismatch');
    const completed=bracket.length===1&&exact(bracket[0])&&bracket[0].completed===true;
    if(bracket.length&&!completed)reasons.push('node_unresolved');
    if(group.some(g=>registry.protectedLeagues.includes(g[1])))reasons.push('reserved_league');
    if(hits(registry.reservedMaps)||registry.reservedSeries.includes(series))reasons.push('reserved_h2');
    if(registry.claims?.some(c=>c.namespace==='map'?maps.includes(c.id):
      c.namespace==='opendota_series'&&c.id===series))reasons.push('cohort_claim');
    if(hits(monitored))reasons.push('possible_monitor_overlap');
    const r4=registry.r4Series.includes(series)&&maps.every(id=>registry.r4Maps.includes(id));
    const listed=registry.listedSeries.includes(series)&&maps.every(id=>registry.listedMaps.includes(id));
    if(!r4&&!listed)reasons.push('no_full_inventory');
    return {league,series,maps,aligned,completed,r4,listed,reasons,
      decision:reasons.length?'hold':'review_only'};
  });
}

export function summarize(groups,ops,registry){
  const observed=new Set(groups.flatMap(g=>g.maps));
  assert(ops.fives.every(t=>distinct(t.ids)&&t.ids.every(id=>observed.has(id))),'unknown_five_map');
  assert(ops.observations.every(w=>w.ids.every(id=>observed.has(id))),'unknown_monitor_map');
  const sum=test=>groups.filter(test).reduce((n,g)=>n+g.maps.length,0);
  const proposals=groups.filter(g=>g.decision==='review_only');
  const ids=new Set(proposals.flatMap(g=>g.maps));
  return {format:'preparation-series-audit-v1',checkedAt:registry.checkedAt,
    revisions:registry.revisions,revisionsSha:registry.revisionsSha,
    claimsInstalled:registry.claims!==null,leagueGuards:registry.protectedLeagues.length,
    maps:sum(()=>true),series:groups.filter(g=>validId(g.series)).length,
    matchingMaps:sum(g=>g.aligned),nodeCompletedMaps:sum(g=>g.completed),
    r4Maps:sum(g=>g.r4),listedMaps:sum(g=>g.listed),monitorMeetings:ops.observations.length,
    mapHits:Object.fromEntries(['listedMaps','r4Maps','pointers','reservedMaps'].map(k=>[k,
      groups.flatMap(g=>g.maps).filter(id=>registry[k].includes(id)).length])),
    seriesHits:Object.fromEntries(['listedSeries','r4Series','reservedSeries'].map(k=>[k,
      groups.filter(g=>registry[k].includes(g.series)).length])),
    issues:Object.fromEntries([...new Set(groups.flatMap(g=>g.reasons))].sort().map(r=>[r,sum(g=>g.reasons.includes(r))])),
    reviewSeries:proposals.map(g=>g.series).sort(),reviewMaps:ids.size,
    byLeague:Object.fromEntries([...new Set(groups.map(g=>g.league))].sort().map(l=>[l,{
      maps:sum(g=>g.league===l),review:sum(g=>g.league===l&&g.decision==='review_only')}])),
    byFive:ops.fives.map(t=>({team:t.name,joint:t.ids.length,review:t.ids.filter(id=>ids.has(id)).length,
      wholeSeries:proposals.filter(g=>g.maps.every(id=>t.ids.includes(id))).map(g=>g.series).sort()})),
    // Bind review to full map lists, never use this report as an admission list.
    proposalSha256:sha(JSON.stringify(proposals.map(g=>[g.league,g.series,g.maps])
      .sort((a,b)=>a[1].localeCompare(b[1])))),
    admitted:0};
}

// Diagnostic counts only. No account IDs, role assignments or absolute rates leave Explorer.
export function roleCheckQuery(groups,teamMaps,teamId){
  assert(validId(teamId)&&distinct(teamMaps)&&teamMaps.length>=3&&teamMaps.length<=20);
  const selected=groups.filter(g=>g.maps.some(id=>teamMaps.includes(id)));
  const ids=selected.flatMap(g=>g.maps);
  assert(same(ids,teamMaps)&&distinct(ids)&&selected.every(g=>g.decision==='review_only'&&g.r4&&
    g.aligned&&g.reasons.length===0&&validId(g.league)&&validId(g.series)),'unreviewed_or_partial_series');
  const keys=selected.flatMap(g=>g.maps.map(m=>'('+m+'::bigint,'+g.league+','+g.series+')'));
  return `WITH wanted(id,l,s) AS (VALUES ${keys.join(',')}),
side AS (
 SELECT m.match_id mid,p.account_id a,p.player_slot slot,p.lane_role lane,p.gold_per_min rate
 FROM wanted w JOIN matches m ON m.match_id=w.id AND m.leagueid=w.l AND m.series_id=w.s
 JOIN player_matches p ON p.match_id=m.match_id
 WHERE (m.radiant_team_id=${teamId} AND m.dire_team_id<>${teamId} AND p.player_slot BETWEEN 0 AND 4)
    OR (m.dire_team_id=${teamId} AND m.radiant_team_id<>${teamId} AND p.player_slot BETWEEN 128 AND 132)
), shape AS (
 SELECT mid FROM side GROUP BY mid HAVING count(*)=5 AND count(DISTINCT a)=5 AND count(DISTINCT slot)=5
 AND min(a)>0 AND count(*) FILTER(WHERE lane=1)=2 AND count(*) FILTER(WHERE lane=2)=1 AND count(*) FILTER(WHERE lane=3)=2
), ranks AS (
 SELECT mid,a,lane,rate,min(rate) OVER w lo,max(rate) OVER w hi FROM side JOIN shape USING(mid)
 WINDOW w AS (PARTITION BY mid,lane)
), roles AS (
 SELECT mid,a,CASE WHEN lane=2 THEN 2 WHEN lo>0 AND hi>lo THEN
   CASE WHEN lane=1 THEN CASE WHEN rate=hi THEN 1 ELSE 5 END ELSE CASE WHEN rate=hi THEN 3 ELSE 4 END END
 END pos FROM ranks
)
SELECT (SELECT count(DISTINCT mid)::int FROM side) AS maps,
 (SELECT count(DISTINCT a)::int FROM side) AS players,
 (SELECT count(*)::int FROM shape) AS standard,
 (SELECT count(*)::int FROM (SELECT mid FROM roles GROUP BY mid HAVING count(DISTINCT pos)=5) ok) AS usable,
 (SELECT count(*)::int FROM (SELECT a FROM roles GROUP BY a HAVING count(DISTINCT pos)>1) bad) AS conflicting`;
}

export function checkRoles(groups,teamMaps,teamId,receipt){
  assert.equal(receipt.query,roleCheckQuery(groups,teamMaps,teamId),'unexpected_role_scope');
  assert.equal(sha(receipt.body),receipt.sha256,'role_count_changed');
  const {rows,rowCount,err}=JSON.parse(receipt.body);
  assert(err===null&&rowCount===1&&rows.length===1);
  const [{maps,players,standard,usable,conflicting}]=rows;
  assert(maps===teamMaps.length&&players===5,'wrong_team');
  assert([standard,usable,conflicting].every(n=>Number.isInteger(n)&&n>=0));
  assert(usable<=standard&&standard<=maps&&conflicting<=players);
  return {teamId,maps,players,standard,usable,conflicting,thresholdMet:usable>=3&&conflicting===0};
}

// Only aggregate field presence. lane_pos being non-null does not prove a usable lane_role.
export function coverageQuery(candidate,focus,roles=false){
  assert(candidate.length>focus.length&&focus.length>0&&distinct(candidate)&&distinct(focus));
  assert(focus.every(id=>candidate.includes(id)),'unknown_focus');
  return `WITH coverage AS (
 SELECT p.match_id, count(*)::int AS slots,count(distinct p.account_id)::int AS accounts,
 count(p.${roles?'lane_role':'lane_pos'})::int AS lanes,count(p.gold_per_min)::int AS rates
 FROM player_matches p WHERE p.match_id IN (${candidate.join(',')}) GROUP BY p.match_id
)
SELECT (match_id IN (${focus.join(',')})) AS focus,count(*)::int AS maps,
 count(*) FILTER(WHERE slots=10 AND accounts=10)::int AS roster,
 count(*) FILTER(WHERE lanes=10)::int AS ${roles?'with_lane_roles':'with_position_data'},
 count(*) FILTER(WHERE rates=10)::int AS with_rate_data
 FROM coverage GROUP BY 1 ORDER BY 1`;
}

export function availability(groups,ops,team,receipt,roles=false){
  const candidate=groups.filter(g=>g.decision==='review_only').flatMap(g=>g.maps);
  const focus=ops.fives.find(t=>t.name===team).ids.filter(id=>candidate.includes(id));
  assert.equal(receipt.query,coverageQuery(candidate,focus,roles),'unexpected_coverage_scope');
  assert.equal(sha(receipt.body),receipt.sha256,'coverage_changed');
  const {rows,rowCount,err}=JSON.parse(receipt.body);
  assert(err===null&&rowCount===2&&rows.length===2);
  return rows.map((row,i)=>{
    const expected=i?focus.length:candidate.length-focus.length;
    assert.equal(row.focus,i===1);
    assert.equal(row.maps,expected);
    const {roster,with_rate_data:rate}=row;
    const position=roles?row.with_lane_roles:row.with_position_data;
    assert([roster,position,rate].every(n=>Number.isInteger(n)&&n>=0&&n<=expected));
    return {group:i?team:'remaining',maps:expected,roster,[roles?'laneRole':'position']:position,rate};
  });
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [prefix,mode,focus,teamId,...extra]=process.argv.slice(2);
  assert(!teamId||mode==='--coverage');
  assert(prefix&&!extra.length&&(!mode&&!focus||mode==='--snapshot-registry'&&!focus||mode==='--coverage'&&focus));
  if(mode==='--snapshot-registry'){
    const {registrySnapshot}=await import('./audit-registry.mjs');
    await writeFile(prefix+'-registry.json',JSON.stringify(await registrySnapshot()),{flag:'wx'});
  }
  const sources={};
  async function load(name){
    const bytes=await readFile(prefix+'-'+name+'.json');
    sources[name]=sha(bytes);
    return JSON.parse(bytes);
  }
  const games=members(await load('members')),ops=await load('ops'),registry=await load('registry');
  const grids=[];
  for(const league of [...new Set(games.map(g=>g[1]))].sort()){
    const grid=await load('valve-'+league);
    assert.equal(grid.league,league);
    grids.push(grid);
  }
  const groups=review(games,grids,registry,ops.observations.flatMap(w=>w.ids));
  const report=summarize(groups,ops,registry);
  if(mode==='--coverage'){
    report.coverage=availability(groups,ops,focus,await load('availability'));
    report.roleCoverage=availability(groups,ops,focus,await load('role-count'),true);
    if(teamId){
      const joint=ops.fives.find(t=>t.name===focus).ids;
      const selected=groups.filter(g=>g.decision==='review_only').flatMap(g=>g.maps);
      report.roleCheck=checkRoles(groups,joint.filter(id=>selected.includes(id)),teamId,await load('role-check'));
    }
  }
  console.log(JSON.stringify({...report,sources},null,2));
}
