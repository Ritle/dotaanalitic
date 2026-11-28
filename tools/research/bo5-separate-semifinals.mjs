import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {feederOutcome} from './bo5-finalist-routes.mjs';

const pins={
  routes:['.tools/s3-09-bo5-finalist-routes.json','57b8e3945159a8d21dd842b3f303cf81f39693b31ca1b7e4d25ed6f65f46d92c'],
  history:['.tools/s3-09-series-five-history.json','d303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f']
};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
async function load([path,digest]) {
  const bytes=await readFile(path);
  assert.equal(sha(bytes),digest,path);
  return JSON.parse(bytes);
}
const same=(a,b)=>a.length===b.length && a.toSorted().join('/')===b.toSorted().join('/');

export function measureSeparate(final,feeders) {
  assert.equal(feeders.length,2);
  assert(same(feeders.map(r=>r.winner),final.teams));
  assert.equal(new Set(feeders.flatMap(r=>r.teams)).size,4,'semifinal participants overlap');
  assert.notEqual(feeders[0].series,feeders[1].series);
  const rest=feeders.map(({series,winner,teams,endedAt})=>{
    assert.equal(teams.length,2);
    assert(teams.includes(winner) && series!==final.series && typeof endedAt==='string');
    const seconds=(Date.parse(final.cutoff)-Date.parse(endedAt))/1000;
    assert(Number.isSafeInteger(seconds) && seconds>0,'semifinal must finish before final start');
    return {team:winner,series,endedAt,seconds};
  });
  const differenceSeconds=Math.abs(rest[0].seconds-rest[1].seconds);
  return {series:final.series,league:final.league,edition:final.edition,cutoff:final.cutoff,
    rest,differenceSeconds,longerRestTeam:differenceSeconds===0?null:
      rest.find(r=>r.seconds===Math.max(...rest.map(v=>v.seconds))).team};
}

function verifiedFeeder({series,team,endedAt},league,history) {
  const h=history.get(series);
  assert(h && h.league===league && h.winner===team);
  const canonicalEnd=new Date(Number(BigInt(h.end)/1000n)).toISOString();
  assert(endedAt===undefined || endedAt===canonicalEnd);
  return {series,winner:team,teams:h.teams,endedAt:canonicalEnd};
}

// Archived timing lead based on the first observed map of a single provider
// fragment. The full-final reconciliation in bo5-blast6-final.mjs corrects
// this cutoff while preserving the original report for reproducibility.
function blastTiming(raw,corpus,history) {
  const groups=new Map();
  function visit(g) {
    assert(!groups.has(g.node_group_id));
    groups.set(g.node_group_id,g);
    g.node_groups.forEach(visit);
  }
  raw.node_groups.forEach(visit);
  const id='1065068', league='19099';
  assert.equal(String(raw.info.league_id),league);
  const native=new Map(raw.series_infos.map(s=>[String(s.series_id),s]));
  assert.equal(native.size,raw.series_infos.length);
  const finalGroups=[...groups.values()].filter(g=>g.nodes.some(n=>String(n.series_id)===id));
  assert.equal(finalGroups.length,1);
  const [finalGroup]=finalGroups;
  const target=finalGroup.nodes.find(n=>String(n.series_id)===id), series=native.get(id);
  assert(/^Grand Finals?$/i.test(finalGroup.name) && series.series_type===2 && target.node_type===3 && target.has_started);
  const previousGroups=finalGroup.incoming_node_group_ids.map(id=>groups.get(id));
  assert.equal(previousGroups.length,2);
  assert(previousGroups.every(g=>g && /^Semi Final/i.test(g.name) && g.advancing_team_count===1 &&
    g.advancing_node_group_id===finalGroup.node_group_id && g.nodes.length===1));
  assert(previousGroups.every(g=>!g.incoming_node_group_ids.some(id=>previousGroups.some(p=>p.node_group_id===id))));
  const feeders=previousGroups.map(g=>{
    const [node]=g.nodes, series=String(node.series_id);
    const outcome=feederOutcome(node,native.get(series));
    assert.deepEqual(history.get(series).maps,outcome.ids);
    return verifiedFeeder({series,team:outcome.winner},league,history);
  });
  const [audit]=corpus.audit.rows.filter(r=>r.providerSeriesId===id);
  assert(audit.independence==='exposed' && audit.terminalObserved===false);
  const [group]=corpus.plans.flatMap(p=>p.groups).filter(g=>g.providerSeriesId===id);
  const first=group.maps.toSorted((a,b)=>a.startedAt.localeCompare(b.startedAt))[0];
  assert(first.isPro && first.externalLeague===league && first.outcome.status==='verified');
  assert.equal(String(target.matches[0].match_id),first.id);
  assert.equal(String(series.match_ids[0]),first.id);
  assert.equal(Date.parse(first.startedAt),1000*series.start_time);
  const teams=[first.externalRadiant,first.externalDire];
  assert(same(teams,[series.team_id_1,series.team_id_2].map(String)));
  assert(same(teams,[target.team_id_1,target.team_id_2].map(String)));
  return {...measureSeparate({series:id,league,edition:'BLAST SLAM VI',teams,cutoff:first.startedAt},feeders),
    firstMap:first.id,scope:'timing_only_incomplete_target'};
}

async function run() {
  const [routes,history]=await Promise.all(Object.values(pins).map(load));
  const blastPin=routes.sources['19099'].raw, corpusPin=routes.inputs.corpus;
  const [blast,corpus]=await Promise.all([blastPin,corpusPin].map(load));
  const accepted=new Map(history.accepted.map(r=>[r.id,r]));
  assert.equal(routes.rows.length,23);
  assert.equal(new Set(routes.rows.map(r=>r.series)).size,23);
  const primary=routes.rows.filter(r=>r.kind==='other_format' && r.reason==='two_elimination_semifinals' && r.bothVerified)
    .map(r=>measureSeparate(r,r.routes.map(feeder=>verifiedFeeder(feeder,r.league,accepted))));
  assert.equal(primary.length,1);
  const supplemental=blastTiming(blast,corpus,accepted);
  assert(routes.rows.every(r=>r.series!==supplemental.series));
  const coverage=Object.fromEntries([...Map.groupBy(routes.rows,r=>r.kind)].map(([k,v])=>[k,v.length]));
  return {format:'bo5-separate-semifinals-v1',purpose:'development_coverage_only',registration:'760debe',
    inputs:{...pins,blast:blastPin,corpus:corpusPin},cohortSize:routes.rows.length,coverage,primary,supplemental};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
