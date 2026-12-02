import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {leagueRosterOriginal} from '../../packages/ingestion/dist/index.js';
import {projectGraph} from './bo3-live-timing-core.mjs';
import {discoverMaps,sha,timingState} from './dl30-parallel-timing-core.mjs';

const [directory,...extra]=process.argv.slice(2);
assert(directory&&!extra.length,'Expected an archived Valve receipt directory');
const planBytes=await readFile(new URL('./dl30-parallel-timing-plan.json',import.meta.url));
const plan=JSON.parse(planBytes);
const rehearsal={...plan,windowStart:'2026-12-02T10:30:00.000Z',windowEnd:'2026-12-03T03:00:00.000Z'};
const names=(await readdir(directory)).filter(n=>/^receipt-\d+-\d+\.json$/.test(n));
const receipts=await Promise.all(names.map(async name=>JSON.parse(await readFile(join(directory,name)))));
const graphs=receipts.filter(r=>r.kind==='graph'&&!r.error).sort((a,b)=>a.fetchedAt.localeCompare(b.fetchedAt));
assert(graphs.length>0,'Expected at least one successful graph');
const expectedUrl=leagueRosterOriginal(plan.leagueId);
const scheduled=[],replayed=[],firstSeen=new Map(),firstTerminal=new Map(),bursts=[];
for(const graph of graphs){
  assert.equal(graph.url,expectedUrl);
  assert.match(graph.bodySha256,/^[a-f0-9]{64}$/);
  const bytes=await readFile(join(directory,graph.bodySha256+'.body'));
  assert.equal(sha(bytes),graph.bodySha256);
  const nodes=projectGraph(bytes,{url:graph.url,fetchedAt:graph.fetchedAt,status:graph.httpStatus,sha256:graph.bodySha256,file:'vps-graph'});
  scheduled.push({...graph,maps:discoverMaps(nodes,plan)});
  replayed.push({...graph,maps:discoverMaps(nodes,rehearsal)});
  let newMaps=0;
  for(const node of nodes){
    if(node.terminal&&!firstTerminal.has(node.nodeId))firstTerminal.set(node.nodeId,graph.fetchedAt);
    for(const map of node.matches){
      if(firstSeen.has(map.id))continue;
      firstSeen.set(map.id,{firstValveAt:graph.fetchedAt,nodeId:node.nodeId});
      newMaps++;
    }
  }
  if(newMaps)bursts.push({at:graph.fetchedAt,newMaps});
}
const replay=timingState(replayed,[]),tomorrow=timingState(scheduled,[]);
const actual=new Map(replay.map(row=>[row.target.mapId,row]));
const rows=[...firstSeen].map(([mapId,first])=>({
  mapId,...first,detectedAt:actual.get(mapId)?.discoveredAt??null,
  seriesClosedAt:firstTerminal.get(first.nodeId)??null,
  conflict:actual.get(mapId)?.conflict??null,
})).sort((a,b)=>a.mapId.localeCompare(b.mapId));
const report={format:'dl30-map-discovery-rehearsal-v1',planSha256:sha(planBytes),lastGraphAt:graphs.at(-1).fetchedAt,
  successfulGraphs:graphs.length,appeared:rows.length,detected:replay.length,
  sameFirstReceipt:rows.filter(r=>r.detectedAt===r.firstValveAt).length,
  beforeSeriesClosed:rows.filter(r=>r.detectedAt&&r.seriesClosedAt&&r.detectedAt<r.seriesClosedAt).length,
  conflicts:replay.filter(r=>r.conflict).length,admittedByRoundTwoPlan:tomorrow.length,
  maxNewMapsPerGraph:Math.max(0,...bursts.map(r=>r.newMaps)),rows};
console.log(JSON.stringify(report,null,2));
