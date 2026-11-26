import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {captureMapResults,hash} from './bo3-v2-map-receipts.mjs';

export function replay(history,targets) {
  // At every timestamp, starts and prediction snapshots precede all completions at that timestamp.
  const events=history.flatMap(m=>[{at:m.start,type:0,id:m.id,map:m},{at:m.end,type:2,id:m.id,map:m}]);
  const ready=[];
  for(const target of targets)events.push({at:target.start,type:1,id:target.seriesId,target});
  events.sort((a,b)=>a.at-b.at || a.type-b.type || Number(a.id)-Number(b.id));
  const states=new Map(),deltas=new Map();
  const state=id=>states.get(id)??{rating:1500,count:0};
  const mean=ids=>ids.toSorted((a,b)=>Number(a)-Number(b)).reduce((sum,id)=>sum+state(id).rating,0)/5;
  for(const event of events){
    const m=event.map;
    if(event.type===0){
      const d=mean(m.players.slice(0,5))-mean(m.players.slice(5));
      deltas.set(m.id,32*(Number(m.won)-1/(1+10**(-d/400))));
    } else if(event.type===2){
      const delta=deltas.get(m.id);assert(Number.isFinite(delta));
      for(const [i,id] of m.players.entries()){
        const prior=state(id);
        states.set(id,{rating:prior.rating+(i<5?delta:-delta),count:prior.count+1});
      }
    } else {
      const t=event.target;
      const counts=[...t.a,...t.b].map(id=>state(id).count);
      const enough=counts.every(n=>n>=5);
      ready.push({...t,status:enough?'ready':'unavailable',reason:enough?null:'INSUFFICIENT_HISTORY',counts,
        difference:enough?mean(t.a)-mean(t.b):null});
    }
  }
  return ready;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [inventory,dir,out]=process.argv.slice(2);
  const bytes=await readFile(inventory),i=JSON.parse(bytes);
  const targetIds=new Set(i.rows.flatMap(r=>r.mapIds??[]));
  const targetLeagues=new Set(i.rows.map(r=>r.editionId));
  assert(i.historyMaps.every(m=>!targetLeagues.has(String(m.league))&&!targetIds.has(m.id)));
  const result=await captureMapResults(i.historyMaps.map(m=>m.id),dir);
  const facts=new Map(result.rows.map(m=>[m.match_id,m]));
  const history=i.historyMaps.map(m=>{
    const r=facts.get(m.id);assert(r && r.leagueid===m.league && r.series_id===m.series && r.start_time===m.start &&
      r.start_time+r.duration===m.end && r.radiant_team_id===m.radiant && r.dire_team_id===m.dire);
    assert(m.players.length===10 && new Set(m.players).size===10 && m.end>m.start);
    return {...m,won:r.radiant_win};
  });
  const snapshots=new Map(replay(history,i.rows.filter(r=>r.status==='candidate')).map(r=>[r.meetingId,r]));
  const rows=i.rows.map(r=>snapshots.get(r.meetingId)??r);
  const allowed=rows.filter(r=>r.status!=='excluded'),ready=allowed.filter(r=>r.status==='ready');
  const coverage={played:rows.length,eligible:allowed.length,ready:ready.length,editions:new Set(ready.map(r=>r.editionId)).size};
  const data={format:'historical-bo3-v2-frozen-features',inventorySha256:hash(bytes),sourceHashes:i.hashes,
    registryRevisions:i.revisions,historyMaps:history.length,historySource:result.sources,coverage,rows};
  await writeFile(out,JSON.stringify(data)+'\n',{flag:'wx'});console.log(coverage);
}
