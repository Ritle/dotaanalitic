import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {evidenceMicros,replayRolling} from './bo3-rolling-core.mjs';

const DIR='.tools/epl-monitor-preparation/';
const inputs={
  history:[DIR+'bo3-2023-dl20-dpc-chronological-final.json','aabfcd47eb5a272f1ca1117cd6c8ac6ead97314f9f3e7d8a309a448c56003591'],
  coverage:[DIR+'bo3-2023-pc2-coverage-after-ten.json','de66306165c249f6effe057ca75cd1202d501f4badaffd71242dd3568a33a6de']
};
const {initialRating,k,scale,minCompletedProMapsPerPlayer}=V1_FEATURE_POLICY;
const abstain='DIAGNOSTIC_ONLY_NO_PROBABILITY';
const sha=x=>createHash('sha256').update(x).digest('hex');
const json=x=>JSON.stringify(x,null,2)+'\n';
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const id=x=>typeof x==='string'&&/^[1-9]\d*$/.test(x);
const clock=x=>typeof x==='string'&&/^\d+$/.test(x);
const byPlayer=(a,b)=>cmp(BigInt(a.playerId),BigInt(b.playerId));

export function guardHistory(history,series,{cutoffAtUs,deniedMaps,deniedSeries}) {
  assert(clock(cutoffAtUs),'invalid cutoff');
  const cutoff=BigInt(cutoffAtUs);
  const declared=new Map(series.map(s=>[s.seriesId,s.maps]));
  assert.equal(declared.size,series.length,'duplicate series declaration');
  const seen=new Set(),groups=new Map();
  for(const map of history){
    const {matchId,seriesKey,nativeSeriesId,startedAtUs,completedAtUs,seriesCompletedAtUs}=map;
    const alias=seriesKey?.startsWith('opendota:')?seriesKey.slice('opendota:'.length):seriesKey;
    assert(id(matchId)&&!seen.has(matchId)&&!deniedMaps.has(matchId)&&
      ![alias,nativeSeriesId].some(s=>deniedSeries.has(s)), 'duplicate or protected history map/series');
    assert(clock(startedAtUs)&&clock(completedAtUs)&&clock(seriesCompletedAtUs),'unknown source clock');
    const [start,end,seriesEnd]=[startedAtUs,completedAtUs,seriesCompletedAtUs].map(BigInt);
    assert(start<end&&end<=seriesEnd&&seriesEnd<cutoff,'history not complete before cutoff');
    assert(map.isPro===true&&typeof map.teamAWon==='boolean','unverified pro outcome');
    assert.equal(map.knownAt,null,'unexpected availability claim');
    const a=map.teamA.map(p=>p.playerId),b=map.teamB.map(p=>p.playerId);
    assert(a.length===5&&b.length===5&&[...a,...b].every(id)&&new Set([...a,...b]).size===10,'invalid canonical lineup');
    assert(declared.has(alias),'unlisted series');
    const maps=groups.get(alias)??[];
    maps.push({start,end,seriesEnd});
    groups.set(alias,maps);
    seen.add(matchId);
  }
  assert.equal(groups.size,declared.size,'missing background series');
  for(const [key,maps] of groups){
    assert([2,3].includes(maps.length)&&maps.length===declared.get(key),'partial background BO3');
    const ordered=maps.toSorted((a,b)=>cmp(a.start,b.start)),end=ordered.at(-1).end;
    assert(ordered.every((m,i)=>m.seriesEnd===end&&(!i||ordered[i-1].end<=m.start)),'inconsistent series time bounds');
  }
}

// Independent small-pool oracle. Recompute the prefix at each start from deltas of
// maps ending strictly earlier, ordered by completion and then ID.
function reference(history,cutoff,playerIds){
  const maps=history.map(m=>({id:BigInt(m.matchId),start:BigInt(m.startedAtUs),end:BigInt(m.completedAtUs),
    won:m.teamAWon,a:m.teamA.toSorted(byPlayer).map(p=>p.playerId),b:m.teamB.toSorted(byPlayer).map(p=>p.playerId)}));
  const byEnd=maps.toSorted((a,b)=>cmp(a.end,b.end)||cmp(a.id,b.id));
  const starts=new Map(),deltas=new Map();
  function stateAt(time,ids){
    const states=new Map(ids.map(id=>[id,{playerId:id,rating:initialRating,completedMaps:0}]));
    for(const map of byEnd){
      if(map.end>=time)break;
      const delta=deltas.get(map.id);
      assert(Number.isFinite(delta),'missing earlier expectation');
      for(const [side,sign] of [[map.a,1],[map.b,-1]])for(const id of side){
        const p=states.get(id);
        if(p){p.rating+=sign*delta;p.completedMaps++;}
      }
    }
    return [...states.values()];
  }
  for(const m of maps.toSorted((a,b)=>cmp(a.start,b.start)||cmp(a.id,b.id))){
    const participants=[...m.a,...m.b];
    const before=stateAt(m.start,participants);
    const mean=rows=>rows.reduce((x,p)=>x+p.rating,0)/5;
    const means=[mean(before.slice(0,5)),mean(before.slice(5))];
    const delta=k*(Number(m.won)-1/(1+10**(-(means[0]-means[1])/scale)));
    deltas.set(m.id,delta);
    starts.set(m.id,{means,delta,counts:before.map(p=>p.completedMaps)});
  }
  return {starts,final:stateAt(cutoff,playerIds)};
}

export function auditReplay(history,series,scope,coverage) {
  guardHistory(history,series,scope);
  const players=Object.keys(coverage).map(playerId=>({playerId})).sort(byPlayer);
  assert(players.length===10&&players.every(p=>id(p.playerId)),'invalid monitored identities');
  const cutoff=BigInt(scope.cutoffAtUs),playerIds=players.map(p=>p.playerId);
  const expected=reference(history,cutoff,playerIds);
  // The ten IDs are split only to pass the observer API. This is not a target
  // lineup and the fixed abstention reason prevents computing a side difference.
  const probe={cutoffAtUs:scope.cutoffAtUs,mapIds:[...scope.deniedMaps],seriesKey:scope.targetSeriesKey,
    teamA:players.slice(0,5),teamB:players.slice(5)};
  const actual=new Map();
  let final;
  const run=replayRolling(history,[],probe,[abstain],'per_map',(m,delta,count,means)=>{
    actual.set(m.id,{delta,means,counts:[...m.a,...m.b].map(p=>count(p.playerId))});
  },undefined,(a,b)=>{
    final=[...a,...b].map(({playerId,rating,completedMaps})=>({playerId,rating,completedMaps}));
  });
  assert.equal(run.difference,null);
  assert.deepEqual(actual,expected.starts,'pre-start Elo inputs differ from strict-prefix reference');
  assert.deepEqual(final,expected.final,'final Elo differs from strict-prefix reference');
  assert(final.every(p=>p.completedMaps===coverage[p.playerId]),'replayed player history differs from frozen coverage');
  const minimum=Math.min(...final.map(p=>p.completedMaps));
  assert.deepEqual(run.reasons,minimum<minCompletedProMapsPerPlayer?[abstain,'INSUFFICIENT_PLAYER_HISTORY']:[abstain]);
  return {maps:history.length,series:series.length,checkedPreStartStates:actual.size,minimumPlayerMaps:minimum,
    provenHistoricalAvailabilityMaps:0,perPlayerCoverageMatched:true,prefixReferenceMatched:true,
    ratingStateSha256:sha(json(final)),startTraceSha256:sha(json([...actual].map(([key,state])=>[String(key),state])))};
}

async function pinned([path,digest]){
  const bytes=await readFile(path);
  assert.equal(sha(bytes),digest,'input does not match frozen bytes: '+path);
  return JSON.parse(bytes);
}
async function run(){
  const [snapshot,coverage]=await Promise.all([pinned(inputs.history),pinned(inputs.coverage)]);
  assert.equal(snapshot.format,'bo3-dl20-dpc-chronological-background-v1');
  assert.equal(snapshot.outcomeAvailabilityBasis,'retrospective_current_receipts_only');
  assert(snapshot.completeAuditedDpcPool&&snapshot.completeGlobalCareerHistory===false&&
    snapshot.targetOutcomesRead===false&&snapshot.forecastingPerformed===false&&snapshot.blocked.length===0);
  const row=coverage.rows.find(r=>r.meetingId==='787858');
  assert(row?.after.strict&&row.noRecordedOverlap&&row.archivalPossibility&&row.mapIds.includes(row.firstMapId)&&
    snapshot.target.meetingId===row.meetingId&&snapshot.target.cutoff===row.cutoff,'target metadata changed');
  const scope={cutoffAtUs:String(evidenceMicros(row.cutoff)),targetSeriesKey:'opendota:'+row.seriesId,
    deniedMaps:new Set(coverage.rows.flatMap(r=>r.mapIds)),deniedSeries:new Set(coverage.rows.map(r=>r.seriesId))};
  assert.equal(scope.deniedMaps.size,310);
  const depth=snapshot.context.historyFloor;
  const report=auditReplay(snapshot.history,snapshot.series,scope,depth.perPlayer);
  assert(report.maps===46&&report.series===20&&report.minimumPlayerMaps===depth.minimumFound&&depth.passed);
  const permuted=snapshot.history.toReversed().map(m=>({...m,teamA:m.teamA.toReversed(),teamB:m.teamB.toReversed()}));
  assert.deepEqual(auditReplay(permuted,snapshot.series.toReversed(),scope,depth.perPlayer),report,'input order changed Elo');
  return {format:'bo3-dl20-dpc-elo-replay-audit-v1',scope:'bounded_dpc_background_only',
    inputs:Object.fromEntries(Object.entries(inputs).map(([name,[,digest]])=>[name,digest])),
    engineSha256:sha(await readFile(new URL('./bo3-rolling-core.mjs',import.meta.url))),
    policy:{initialRating,k,scale,minCompletedProMapsPerPlayer,update:'per_map_at_completion',
      expectedAt:'map_start_using_strictly_earlier_completions',availability:'retrospective_current_receipts_only'},
    target:{meetingId:row.meetingId,cutoff:row.cutoff},protectedMapIdsExcluded:scope.deniedMaps.size,
    audit:{...report,permutedInputMatched:true},targetOutcomesRead:false,forecastingPerformed:false,
    independentlyAdmitted:0,activationAllowed:false,workingDatabaseWrites:0};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [out,...extra]=process.argv.slice(2);
  assert(out&&!extra.length,'output file required');
  const report=await run(),body=json(report);
  await writeFile(out,body,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(body),...report.audit,targetOutcomesRead:false,forecastingPerformed:false}));
}
