import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';

const root='.tools/bo5-inventory-20261128';
const pins={
  archive:[root+'/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'],
  history:['.tools/s3-09-series-five-history.json','d303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f'],
  clocks:['.tools/bo3-historical-map-metadata-20261123.json','81f6f8aca278bb35f94aaa6185f13a578edad500a0e6f3581b1da4af77c36bb0']
};
const same=(a,b)=>a.length===b.length && a.toSorted().join('/')===b.toSorted().join('/');
const iso=s=>new Date(s*1000).toISOString();
const seconds=date=>Date.parse(date)/1000;
const distinct=values=>new Set(values).size===values.length;

function index(raw) {
  const nodes=new Map(), groups=new Map();
  function visit(g) {
    assert(!groups.has(g.node_group_id));
    groups.set(g.node_group_id,g);
    for(const n of g.nodes) {
      assert(n.node_id>0 && !nodes.has(n.node_id) && n.node_group_id===g.node_group_id);
      nodes.set(n.node_id,n);
    }
    g.node_groups.forEach(visit);
  }
  raw.node_groups.forEach(visit);
  return {nodes,groups};
}

// Each incoming edge must be corroborated in the opposite direction. A lower
// final receives the loser of the upper final, and sends its winner to the target.
export function classify(raw,id) {
  const graph=index(raw), {nodes}=graph;
  const matches=[...nodes.values()].filter(n=>String(n.series_id)===id);
  if(matches.length!==1) return {kind:'unknown',reason:'target_node_missing_or_ambiguous',feeders:[]};
  return classifyNode(graph,matches[0]);
}

// An upcoming final may not have a native series ID until the lobby opens.
export function upcomingBo5Node(raw) {
  const graph=index(raw);
  const targets=[...graph.nodes.values()].filter(n=>n.node_type===3 && !n.winning_node_id && !n.losing_node_id &&
    !graph.groups.get(n.node_group_id).advancing_node_group_id);
  if(targets.length!==1) return null;
  const target=targets[0];
  return {target,route:classifyNode(graph,target)};
}

function classifyNode({nodes,groups},t) {
  const g=groups.get(t.node_group_id), stage=g.name;
  const result=(kind,reason,feeders=[])=>({kind,reason,stage,targetNode:t.node_id,targetGroup:g.node_group_id,feeders});
  if(/quarter.?final|semi.?final/i.test(stage) && g.advancing_node_group_id)
    return result('non_final','named_round_advances_to_later_group');
  if(t.winning_node_id || t.losing_node_id || g.advancing_node_group_id)
    return result('unknown','target_has_outgoing_edge');
  const incoming=[t.incoming_node_id_1,t.incoming_node_id_2];
  if(incoming.every(id=>id>0) && distinct(incoming)) {
    const feeders=incoming.map(id=>nodes.get(id));
    const reverse=[...nodes.values()].filter(n=>n.winning_node_id===t.node_id || n.losing_node_id===t.node_id);
    if(!feeders.every(n=>n && n.winning_node_id===t.node_id && n.node_group_id===g.node_group_id) ||
        !same(incoming,reverse.map(n=>n.node_id))) return result('unknown','inconsistent_node_edges');
    const upper=feeders.find(n=>n.losing_node_id && feeders.some(b=>b.node_id===n.losing_node_id));
    if(upper) {
      const lower=feeders.find(n=>n!==upper);
      if(lower.losing_node_id===0 && [lower.incoming_node_id_1,lower.incoming_node_id_2].includes(upper.node_id))
        return result('double_elimination','upper_loser_enters_lower_final',[[upper,'upper'],[lower,'lower']]);
    }
    if(g.node_group_type===4 && g.nodes.every(n=>!n.losing_node_id) && feeders.every(n=>!n.losing_node_id))
      return result('other_format','two_elimination_semifinals',feeders.map(n=>[n,'semifinal']));
    return result('unknown','unclassified_node_edges');
  }
  if(incoming.every(id=>id===0) && /grand final/i.test(stage) && g.incoming_node_group_ids.length===2 &&
      distinct(g.incoming_node_group_ids)) {
    const feeders=[];
    for(const id of g.incoming_node_group_ids) {
      const p=groups.get(id);
      if(!p || p.advancing_node_group_id!==g.node_group_id || p.advancing_team_count!==1 || p.nodes.length!==1)
        return result('unknown','inconsistent_group_edges');
      const route=/^UB\b/i.test(p.name)?'upper':/^LB\b/i.test(p.name)?'lower':null;
      if(!route) return result('unknown','group_route_unlabelled');
      feeders.push([p.nodes[0],route]);
    }
    if(distinct(feeders.map(f=>f[1]))) return result('double_elimination','named_advancing_groups',feeders);
  }
  return result('unknown','unverified_entry_path');
}

// Read results only for an identified feeder, never for the target itself.
export function feederOutcome(node,info) {
  const teams=[node.team_id_1,node.team_id_2].map(String), ids=node.matches.map(m=>String(m.match_id));
  assert(info && node.is_completed && node.has_started && Number(info.series_id)===node.series_id);
  assert.deepEqual(ids,info.match_ids.map(String));
  assert(distinct(ids) && same(teams,[info.team_id_1,info.team_id_2].map(String)) && distinct(teams));
  const need=({0:1,1:2,2:3})[info.series_type], wins=[0,0];
  assert(need && Number.isSafeInteger(info.start_time) && info.start_time>0);
  for(const m of node.matches) {
    const side=teams.indexOf(String(m.winning_team_id));
    assert(side>=0 && !wins.includes(need) && Number.isSafeInteger(m.duration) && m.duration>0);
    wins[side]++;
  }
  assert.deepEqual(wins,[node.team_1_wins,node.team_2_wins]);
  assert(wins.includes(need));
  return {teams,ids,winner:teams[wins.indexOf(need)],last:node.matches.at(-1)};
}

function completion(league,node,info,outcome,data) {
  const series=String(info.series_id), h=data.history.get(series), last=String(outcome.last.match_id);
  if(h) {
    assert(h.league===league && same(h.teams,outcome.teams) && h.winner===outcome.winner);
    assert.deepEqual(h.maps,outcome.ids);
    return {end:Number(BigInt(h.end))/1e6,clockSource:'verified_series_history',lastMap:last};
  }
  // The clinching map is identified by the ordered Valve maps and cumulative score.
  const g=data.groups.get(series), m=g?.maps.find(m=>m.id===last);
  if(m && m.isPro && m.externalLeague===league && m.outcome?.status==='verified') {
    const o=m.outcome, start=seconds(m.startedAt), end=seconds(o.completedAt);
    assert(same([m.externalRadiant,m.externalDire],outcome.teams) && m.radiant===o.teamAId);
    assert.equal(o.teamAWon?m.externalRadiant:m.externalDire,outcome.winner);
    assert(start>=info.start_time && end-start===outcome.last.duration);
    return {end,clockSource:'verified_terminal_map',lastMap:last,payloadSha256:o.sourceEvidence.payloadSha256};
  }
  const c=data.clocks.get(last);
  if(c && String(c.leagueid)===league && c.series_id===series) {
    assert(Number(c.start_time)>=info.start_time && c.duration===outcome.last.duration);
    return {end:Number(c.start_time)+c.duration,clockSource:'opendota_archived_map_metadata',lastMap:last};
  }
  return {end:null,clockSource:null,lastMap:last};
}

export function checkTime(clock,start,cutoff) {
  if(clock.end===null) return {status:'end_unknown',endedAt:null};
  assert(Number.isSafeInteger(clock.end) && clock.end>start);
  return {status:clock.end<cutoff?'verified':'not_strictly_before',endedAt:iso(clock.end)};
}

async function run() {
  const [archive,history,clocks]=await Promise.all(Object.values(pins).map(p=>pinned(...p)));
  const corpusPin=history.inputs.corpus, corpus=await pinned(...corpusPin);
  const data={history:new Map(history.accepted.map(s=>[s.id,s])),
    groups:new Map(corpus.plans.flatMap(p=>p.groups).map(g=>[g.providerSeriesId,g])),
    clocks:new Map(clocks.rows.map(m=>[m.match_id,m]))};
  assert.equal(data.clocks.size,clocks.rows.length);
  const targets=archive.local.filter(e=>e.fullSeries && e.firstMapFiveEach);
  assert.equal(targets.length,23);
  assert(distinct(targets.map(e=>e.seriesId)));
  const rows=[],sources={};
  for(const [league,editions] of Map.groupBy(targets,t=>t.leagueId)) {
    const path=root+'/league-'+league+'.json', rec=await pinned(path,archive.inputs[path]);
    const rawPath=rec.source.path??(league==='19101'?'.tools/bo5-path-19101.json':'.tools/h3-gqueue-brackets/'+league+'.json');
    const raw=await pinned(rawPath,rec.rawSha256);
    assert.equal(String(raw.info.league_id),league);
    sources[league]={receipt:[path,archive.inputs[path]],raw:[rawPath,rec.rawSha256],url:rec.source.url,fetchedAt:rec.source.fetchedAt??null};
    const native=new Map(raw.series_infos.map(s=>[String(s.series_id),s]));
    assert.equal(native.size,raw.series_infos.length);
    for(const t of editions) {
      const info=native.get(t.seriesId), cutoff=info.start_time, teams=[info.team_id_1,info.team_id_2].map(String);
      assert(info.series_type===2 && same(t.mapIds,info.match_ids.map(String)) && t.exposed && t.terminal);
      const {feeders,...graph}=classify(raw,t.seriesId);
      if(graph.targetNode) {
        const n=index(raw).nodes.get(graph.targetNode);
        assert(same(teams,[n.team_id_1,n.team_id_2].map(String)));
      }
      const routes=feeders.map(([n,route])=>{
        const prior=native.get(String(n.series_id));
        assert(prior && prior.start_time<cutoff && n.series_id!==info.series_id);
        const o=feederOutcome(n,prior);
        assert(teams.includes(o.winner));
        const clock=completion(league,n,prior,o,data);
        return {team:o.winner,route,series:String(n.series_id),node:n.node_id,group:n.node_group_id,
          startedAt:iso(prior.start_time),...checkTime(clock,prior.start_time,cutoff),lastMap:clock.lastMap,
          clockSource:clock.clockSource,payloadSha256:clock.payloadSha256??null};
      });
      if(routes.length) assert(same(teams,routes.map(r=>r.team)));
      if(graph.reason==='upper_loser_enters_lower_final') {
        const [[upper],[lower]]=feeders;
        const loser=[upper.team_id_1,upper.team_id_2].find(id=>String(id)!==routes[0].team);
        assert([lower.team_id_1,lower.team_id_2].includes(loser),'upper loser missing from lower final');
        const upperEnd=routes[0].endedAt;
        if(upperEnd) assert(seconds(upperEnd)<seconds(routes[1].startedAt),'overlapping bracket rounds');
      }
      rows.push({series:t.seriesId,league,edition:t.name,teams,cutoff:iso(cutoff),...graph,routes,
        bothVerified:routes.length===2 && routes.every(r=>r.status==='verified')});
    }
  }
  return {format:'bo5-finalist-routes-v1',purpose:'development_only',registration:'a579726',deployable:false,
    availability:'archived_bracket_reconstruction',inputs:{...pins,corpus:corpusPin},sources,rows};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2); assert(out && !extra.length);
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});console.log(sha(bytes));
}
