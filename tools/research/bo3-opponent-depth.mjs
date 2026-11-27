import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {paired} from './bo3-fresh-paired-replay.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';
import {pinned, sha} from './bo3-premier-details.mjs';

const parentSha = 'c5241e3102c5a012d8f95482513b72d3dba9d095402a9501d057865e427f3910';
const minimum = V1_FEATURE_POLICY.minCompletedProMapsPerPlayer;
const variants = ['base','shortOnly','establishedOnly','all'];

function compareCompletion(a,b) {
  for (const field of ['completedAtUs','matchId']) {
    const x=BigInt(a[field]), y=BigInt(b[field]);
    if (x!==y) return x<y ? -1 : 1;
  }
  return 0;
}

export function inspectSeries({target,used,additions,reasons,before,after}) {
  if (!additions.length) {
    assert.equal(before,after);
    return {base:before,shortOnly:before,establishedOnly:before,all:after,maps:[]};
  }
  const targetSides=new Map();
  for (const [side,members] of [['A',target.teamA],['B',target.teamB]]) {
    for (const p of members) targetSides.set(p.playerId,side);
  }
  assert.equal(targetSides.size,10);
  const addedIds=new Set(additions.map(m=>m.matchId)), details=new Map();
  function trace(entry, delta, priorCount) {
    const id=String(entry.id);
    if (!addedIds.has(id)) return;
    const sides=[];
    for (const [members,opposition,won,signedDelta] of [[entry.a,entry.b,entry.won,delta],[entry.b,entry.a,!entry.won,-delta]]) {
      const participants=members.filter(p=>targetSides.has(p.playerId))
        .map(p=>({account:p.accountId,targetSide:targetSides.get(p.playerId)}));
      if (!participants.length) continue;
      const opponents=opposition.map(p=>({account:p.accountId,priorMaps:priorCount(p.playerId)}));
      sides.push({participants,opponents,short:opponents.some(p=>p.priorMaps<minimum),won,eloPerPlayer:signedDelta});
    }
    assert(sides.length>0 && !details.has(id),'expected a target participant on this map');
    let group='established';
    if (sides.every(side=>side.short)) group='short';
    else if (sides.some(side=>side.short)) group='mixed';
    details.set(id,{id,startedAtUs:String(entry.start),completedAtUs:String(entry.end),group,sides});
  }
  function probability(extra, observer) {
    const result=replayRolling([...used,...extra],[],target,reasons,'per_map',observer);
    assert(Number.isFinite(result.difference));
    return eloLink(result.difference);
  }
  assert.equal(probability(additions,trace),after);
  const ordered=additions.toSorted(compareCompletion);
  const short=ordered.filter(m=>details.get(m.matchId).group!=='established');
  const established=ordered.filter(m=>details.get(m.matchId).group==='established');
  const prefix=[],maps=[];
  let previous=before;
  for (const m of ordered) {
    prefix.push(m);
    const next=probability(prefix);
    maps.push({...details.get(m.matchId),pBefore:previous,pAfter:next});
    previous=next;
  }
  assert.equal(previous,after);
  return {base:before,shortOnly:probability(short),establishedOnly:probability(established),all:after,maps};
}

export function twoGroupContributions(base,shortOnly,establishedOnly,all) {
  const short=((shortOnly-base)+(all-establishedOnly))/2;
  const established=((establishedOnly-base)+(all-shortOnly))/2;
  assert(Math.abs(short+established-(all-base))<1e-12);
  return {short,established};
}

function summary(rows) {
  const scores={};
  for (const variant of variants) {
    const observations=rows.map(r=>({teamAWon:r.teamAWon,probability:r[variant]}));
    const {n,correct,ties,brier,logLoss}=forecastMetrics(observations);
    scores[variant]={n,correct,ties,brier,logLoss};
  }
  const contributions={};
  for (const metric of ['brier','logLoss']) {
    contributions[metric]=twoGroupContributions(...variants.map(key=>scores[key][metric]));
  }
  const maps=rows.flatMap(r=>r.maps);
  const mapGroups={};
  for (const group of ['short','mixed','established']) {
    const entries=maps.filter(m=>m.group===group);
    mapGroups[group]={uses:entries.length,distinct:new Set(entries.map(m=>m.id)).size,
      deltaBrier:entries.reduce((sum,m)=>sum+m.deltaBrier,0)/rows.length,
      deltaLogLoss:entries.reduce((sum,m)=>sum+m.deltaLogLoss,0)/rows.length};
  }
  for (const [delta,metric] of [['deltaBrier','brier'],['deltaLogLoss','logLoss']]) {
    const parts=Object.values(mapGroups).reduce((sum,g)=>sum+g[delta],0);
    assert(Math.abs(parts-(scores.all[metric]-scores.base[metric]))<1e-12);
  }
  const updates={};
  for (const depth of ['short','established']) {
    const sides=maps.flatMap(m=>m.sides).filter(side=>side.short===(depth==='short'));
    updates[depth]={};
    for (const outcome of ['won','lost']) {
      const results=sides.filter(side=>side.won===(outcome==='won'));
      const count=results.reduce((sum,side)=>sum+side.participants.length,0);
      const total=results.reduce((sum,side)=>sum+side.participants.length*side.eloPerPlayer,0);
      updates[depth][outcome]={playerMapSeriesUses:count,meanPlayerEloDelta:count?total/count:null};
    }
  }
  return {scores,contributions,mapGroups,updates,distinctMaps:new Set(maps.map(m=>m.id)).size};
}

async function diagnostic(gate,results,sources) {
  const parent=await pinned('docs/evidence/s3-09-bo3-fresh-paired-replay.json',parentSha);
  const traces=new Map();
  const repeated=await paired(gate,results,sources,context=>{
    assert(!traces.has(context.seriesId));
    traces.set(context.seriesId,inspectSeries(context));
  });
  assert.equal(sha(JSON.stringify(repeated)+'\n'),parentSha);
  const rows=parent.rows.map(row=>{
    const trace=traces.get(row.seriesId);
    assert.equal(trace.base,row.before);
    assert.equal(trace.all,row.after);
    assert.deepEqual(trace.maps.map(m=>m.id).sort(),row.added.toSorted());
    const maps=trace.maps.map(m=>{
      const losses=p=>forecastMetrics([{probability:p,teamAWon:row.teamAWon}]);
      const old=losses(m.pBefore), next=losses(m.pAfter);
      return {...m,deltaBrier:next.brier-old.brier,deltaLogLoss:next.logLoss-old.logLoss};
    });
    return {edition:row.edition,seriesId:row.seriesId,cutoffAt:row.cutoffAt,teamAWon:row.teamAWon,...trace,maps};
  });
  const changed=rows.filter(r=>r.base!==r.all);
  assert.equal(changed.length,parent.pooled.changed);
  const byEdition=Object.fromEntries(Object.entries(Object.groupBy(changed,r=>r.edition)).map(([id,group])=>[id,summary(group)]));
  return {format:'bo3-opponent-history-diagnostic-v1',purpose:'conditional_development',deployable:false,
    registration:'0b6f5a3',parentSha,minimum,allSeries:summary(rows),changedSeries:summary(changed),byEdition,rows};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [gate,results,sources,out,summaryPath]=process.argv.slice(2);
  const report=await diagnostic(gate,results,sources);
  const bytes=JSON.stringify(report)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  const reportSha256=sha(bytes);
  if (summaryPath) {
    const {rows,format,...totals}=report;
    const series=rows.filter(r=>r.maps.length).map(({maps,...row})=>({...row,addedMaps:maps.length,
      shortOrMixedMaps:maps.filter(m=>m.group!=='established').length}));
    const compact={format:format+'-summary',reportSha256,...totals,series};
    await writeFile(summaryPath,JSON.stringify(compact,null,2)+'\n',{flag:'wx'});
  }
  console.log(JSON.stringify({sha256:reportSha256,changedSeries:report.changedSeries}));
}
