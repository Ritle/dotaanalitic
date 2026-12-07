import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {classify} from './bo5-finalist-routes.mjs';
import {capacity} from './historical-bo3-exposure-capacity.mjs';
import {pinned, sha} from './research-inputs.mjs';
import {combineSeriesExposure} from './review-series-exposure.mjs';

const samePair = (a,b) => a.length===2 && b.length===2 &&
  a[0]!==a[1] && ((a[0]===b[0] && a[1]===b[1]) || (a[0]===b[1] && a[1]===b[0]));

// Each simulation uses only the opening seeds and the winner/loser edges.
// The actual teams in a later target filter observations for that target alone.
export function possibleSides(nodes,finalId,finalists,targets,feeders) {
  const byId = new Map(nodes.map(n => [n.id,n]));
  assert.equal(byId.size,nodes.length);
  const ordered = [];
  const visited = new Set(), active = new Set(), seeds = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    const n = byId.get(id);
    assert(n && !active.has(id),'invalid bracket dependency');
    active.add(id);
    if (!n.parents.length) {
      assert.equal(n.seeds.length,2);
      for (const team of n.seeds) {
        assert(team && !seeds.has(team),'invalid opening seed');
        seeds.add(team);
      }
    } else {
      assert(n.parents.length===2 && n.parents[0]!==n.parents[1]);
      for (const parent of n.parents) {
        visit(parent);
        const p = byId.get(parent);
        assert((p.win===id)!==(p.loss===id),'edge must be reciprocal and unambiguous');
      }
    }
    for (const child of [n.win,n.loss].filter(Boolean)) assert(byId.get(child)?.parents.includes(id));
    active.delete(id);
    visited.add(id);
    ordered.push(n);
  }
  visit(finalId);
  assert.equal(visited.size,nodes.length);
  const final = byId.get(finalId);
  assert(!final.win && !final.loss && final.parents.length===2);
  assert.deepEqual(feeders.map(f=>f.id).sort((a,b)=>a-b),[...final.parents].sort((a,b)=>a-b));
  assert(samePair(feeders.map(f=>f.winner),finalists));
  const index = new Map(ordered.map((n,i)=>[n.id,i]));
  const inputs = ordered.map(n=>n.parents.map(id=>({i:index.get(id),won:byId.get(id).win===n.id})));
  const win = [], lose = [];
  const queries = targets.map(t=>({i:index.get(t.id),teams:t.teams,pair:new Set(),feeders:new Set()}));
  assert(queries.every(q=>q.i!==undefined && q.i<ordered.length-1 && samePair(q.teams,q.teams)));
  const routeQueries = feeders.map(f=>({...f,i:index.get(f.id)}));
  function enumerate(i) {
    const [a,b] = ordered[i].seeds ?? inputs[i].map(p=>p.won?win[p.i]:lose[p.i]);
    if (i===ordered.length-1) {
      if (!samePair([a,b],finalists)) return;
      const routesMatch = routeQueries.every(f=>win[f.i]===f.winner && samePair([win[f.i],lose[f.i]],f.teams));
      for (const q of queries) {
        if (!samePair([win[q.i],lose[q.i]],q.teams)) continue;
        q.pair.add(win[q.i]);
        if (routesMatch) q.feeders.add(win[q.i]);
      }
      return;
    }
    win[i]=a; lose[i]=b; enumerate(i+1);
    win[i]=b; lose[i]=a; enumerate(i+1);
  }
  enumerate(0);
  return queries.map(q=>{
    assert(q.pair.size>0 && q.feeders.size>0,'no compatible bracket for target');
    return {pair:q.pair.size,feeders:q.feeders.size};
  });
}

const sources = {
  panel:['.tools/pc1-bo3-exposure-capacity-r1.json','9668b68cb4b59ac5d3a2099ec89d2bdc301c5e369aaf1fe50e2c1c2e1dff06f6'],
  frames:['.tools/pc1-bo3-elo-inputs-r1.json','142a46cb62166449a47828d23dbe05d4fc2b8c3190f80b5500ef2c02fa257c0b'],
  policy:['docs/evidence/s3-09-direct-elo-bo3-spec.json','2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f']
};
const archived = {
  valve:['bo5-bracket33-14268.json','b675c9a367df3874a351707ff4b787a9f023e7a921e1c3822c84172943b5d3a6'],
  capture:['bo5-inventory-20261128/league-14268.json','ac33651c4bfbb343e8e5f6dd9c571f9f39fbbcbc9c8b3b19cd243e08a4d2c713'],
  bo5:['s3-09-bo5-expanded-brackets.json','4f8dcff38ba47f641f39850946eeef07cfecd75b5f1318b63b8ec264aa7a3112'],
  october:['s304-history-import-apply-r1/references.json','36ebf2072aa9eb1c8dd60fa454fab06145ccb4c4807b6a079e0a5323a1c69bff']
};

async function review(directory) {
  const [panel,frames,policy]=await Promise.all(Object.values(sources).map(pin=>pinned(...pin)));
  const [valve,capture,bo5,october]=await Promise.all(Object.values(archived).map(([name,hash])=>pinned(join(directory,name),hash)));
  assert.equal(String(valve.info.league_id),'14268');
  assert.equal(capture.rawSha256,archived.valve[1]);
  assert.equal(bo5.sources['14268'][1],archived.valve[1]);
  const [oldMap]=october.current.maps.filter(m=>String(m.id)==='6832287527');
  assert.equal(String(oldMap.provider_series_id),'718491');
  const finalists=[oldMap.radiant,oldMap.dire].map(String);
  const graph=classify(valve,'718491');
  assert.equal(graph.kind,'double_elimination');
  const groups=[];
  function visit(g) { groups.push(g); g.node_groups.forEach(visit); }
  valve.node_groups.forEach(visit);
  const group=groups.find(g=>g.node_group_id===graph.targetGroup);
  const nodes=group.nodes.map(n=>{
    const parents=[n.incoming_node_id_1,n.incoming_node_id_2].filter(Boolean);
    return {id:n.node_id,parents,win:n.winning_node_id,loss:n.losing_node_id,
      ...(!parents.length?{seeds:[n.team_id_1,n.team_id_2].map(String)}:{})};
  });
  const final=group.nodes.find(n=>n.node_id===graph.targetNode);
  assert(samePair(finalists,[final.team_id_1,final.team_id_2].map(String)));
  const stored=bo5.recovered.filter(r=>r.series==='718491');
  assert.equal(stored.length,1);
  const feeders=graph.feeders.map(([n])=>{
    const r=stored[0].routes.find(r=>r.series===String(n.series_id));
    assert(r && r.league==='14268' && r.teams.includes(r.winner));
    assert(samePair(r.teams,[n.team_id_1,n.team_id_2].map(String)));
    return {id:n.node_id,teams:r.teams,winner:r.winner};
  });
  const targets=[], rows=[];
  for (const r of panel.rows.filter(r=>r.editionId==='14268')) {
    assert.equal(r.status,'no_recorded_overlap');
    const matches=groups.flatMap(g=>g.nodes.filter(n=>String(n.series_id)===r.seriesId).map(n=>({g,n})));
    assert.equal(matches.length,1);
    const [{g,n}]=matches;
    const frame=frames.meetings.find(m=>m.meetingId===r.meetingId);
    assert(frame?.seriesId===r.seriesId && n.node_type===2 && n.is_completed);
    const teams=[frame.radiant,frame.dire].map(String);
    assert(samePair(teams,[n.team_id_1,n.team_id_2].map(String)));
    assert.deepEqual(n.matches.map(m=>String(m.match_id)).sort(),[...r.mapIds].sort());
    // Validate the presence of real per-map labels without selecting or emitting a winning side.
    assert(n.matches.every(m=>teams.includes(String(m.winning_team_id))));
    if (g===group) targets.push({id:n.node_id,teams});
    else assert(g.is_tiebreaker && !n.winning_node_id && !n.losing_node_id);
    rows.push({meetingId:r.meetingId,seriesId:r.seriesId,mapIds:r.mapIds,node:n.node_id,
      stage:g===group?'playoff':'group_tiebreaker',storedFeeder:feeders.some(f=>f.id===n.node_id)});
  }
  const possibilities=possibleSides(nodes,final.node_id,finalists,targets,feeders);
  const byNode=new Map(targets.map((t,i)=>[t.id,possibilities[i]]));
  for (const r of rows) r.possibleWinningSides=byNode.get(r.node)??null;
  assert(rows.length===18 && targets.length===17 && rows.filter(r=>r.storedFeeder).length===2);
  const totals=capacity(panel.rows.map(r=>r.editionId==='14268'?{...r,status:'exposed'}:r),policy.evaluation);
  return {format:'bo3-ti2022-finalist-disclosure-v1',sources,archived,sourceFetchedAt:capture.source.fetchedAt,
    rows,totals,priorCandidates:panel.totals.possible,independentlyAdmitted:0,seriesScored:0};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [directory,output,...rest]=process.argv.slice(2);
  assert(output && (!rest.length || (rest.length===1 && rest[0]==='--share-exclusions')));
  const report=await review(directory);
  const bytes=JSON.stringify(report,null,2)+'\n';
  if (!rest.length) await writeFile(output,bytes,{flag:'wx'});
  else {
    assert.equal(await readFile(output,'utf8'),bytes,'replay must match saved report before publishing');
    assert(process.env.RESEARCH_DATABASE_URL);
    const local={mapIds:report.rows.flatMap(r=>r.mapIds),seriesKeys:report.rows.flatMap(r=>[
      JSON.stringify(['opendota',r.seriesId]),JSON.stringify(['pandascore',r.meetingId])])};
    const result=await combineSeriesExposure(local,{bracketReview:sha(bytes),valve:archived.valve[1]},process.env.RESEARCH_DATABASE_URL);
    assert(local.mapIds.every(id=>result.known.mapIds.includes(id)) && local.seriesKeys.every(id=>result.known.seriesKeys.includes(id)));
    console.log('shared revisions',result.revisions.length);
  }
  console.log(sha(bytes),report.totals);
}
