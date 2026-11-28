import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {pinned, sha} from './bo3-premier-details.mjs';

const inputs = {
  history: ['.tools/s3-09-series-five-history.json','d303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f'],
  control: ['.tools/s3-09-series-form-calibration.json','aa5a1502c647576665db1c66cb210f73d9f5615385c84b42cd105fcc2a9c504e']
};
const recipe = {initialRating:1500, scale:400, k:32};
const thresholds = [1,3,5];

// Events are appended in completion order. A series' expected score uses each
// lineup's rating at its own start, even if another result arrives mid-series.
export function buildTimeline(series) {
  for (const [name,value] of Object.entries(recipe)) assert.equal(V1_FEATURE_POLICY[name],value);
  assert.equal(new Set(series.map(s=>s.id)).size,series.length,'duplicate series');
  const ordered=series.toSorted((a,b)=>Number(BigInt(a.end)-BigInt(b.end)) || a.id.localeCompare(b.id,'en'));
  const states=new Map();
  function before(key,time) {
    return states.get(key)?.findLast(e=>BigInt(e.end)<BigInt(time))?.rating ?? recipe.initialRating;
  }
  for (const s of ordered) {
    assert(BigInt(s.start)<BigInt(s.end) && s.teams.length===2 && new Set(s.teams).size===2 && s.teams.includes(s.winner));
    assert(s.keys.length===2 && s.keys.every(Boolean) && s.keys[0]!==s.keys[1]);
    const [a,b]=s.keys;
    const expected=eloLink(before(a,s.start)-before(b,s.start));
    const change=recipe.k*(Number(s.teams[0]===s.winner)-expected);
    for (const [side,key] of s.keys.entries()) {
      const events=states.get(key)??[];
      const previous=events.at(-1)?.rating??recipe.initialRating;
      events.push({id:s.id,end:s.end,rating:previous+(side===0?change:-change)});
      states.set(key,events);
    }
  }
  return (keys,cutoff)=>{
    const earlier=keys.map(key=>(states.get(key)??[]).filter(e=>BigInt(e.end)<BigInt(cutoff)));
    const ratings=earlier.map(events=>events.at(-1)?.rating??null);
    return {used:earlier.map(events=>events.map(e=>e.id)),ratings,
      probability:ratings.includes(null)?null:eloLink(ratings[0]-ratings[1])};
  };
}

function metrics(rows,field) {
  const m=forecastMetrics(rows.map(r=>({probability:r[field],teamAWon:r.winner==='A'})));
  const ece=m.n?m.reliability.reduce((sum,bin)=>sum+(bin.n?bin.n*Math.abs(bin.meanProbability-bin.observedWinRate):0),0)/m.n:null;
  return {...m,ece};
}

export function compare(rows,minSeries) {
  const paired=rows.filter(r=>r.depth.every(n=>n>=minSeries));
  const five=metrics(paired,'fiveProbability'), players=metrics(paired,'playerProbability');
  const delta=Object.fromEntries(['brier','logLoss'].map(k=>[k,paired.length?five[k]-players[k]:null]));
  return {eligible:paired.length,unavailable:rows.length-paired.length,five,players,delta,
    bothErrorsLower:paired.length?delta.brier<0 && delta.logLoss<0:null};
}

async function run() {
  const [history,control]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  assert.equal(history.format,'series-five-history-v1');
  assert.equal(control.format,'series-form-calibration-v1');
  for (const fmt of ['bo3','bo5']) assert.deepEqual(history.inputs[fmt],control.inputs[fmt+'Form']);
  const native=await pinned(...history.inputs.native);
  const nativeById=new Map(native.flatMap(l=>l.series.map(s=>[s.id,{...s,league:l.leagueId}])));
  const accepted=history.accepted.map(s=>{
    const n=nativeById.get(s.id);
    assert(n && n.league===s.league && Number.isSafeInteger(n.start) && n.start>0);
    assert.deepEqual(n.teams,s.teams);
    assert.deepEqual(n.maps.toSorted(),s.maps.toSorted());
    return {...s,start:String(BigInt(n.start)*1000000n)};
  });
  const formats={};
  for (const bestOf of [3,5]) {
    const targets=history.rows.filter(t=>t.bestOf===bestOf);
    const leagues=new Set(targets.map(t=>t.league)), ids=new Set(targets.map(t=>t.id));
    assert.equal(ids.size,targets.length);
    const latest=targets.reduce((max,t)=>BigInt(t.cutoff)>max?BigInt(t.cutoff):max,0n);
    const eligible=accepted.filter(s=>BigInt(s.end)<latest && s.keys.every(Boolean) &&
      (bestOf===3?!leagues.has(s.league):!ids.has(s.id)));
    const lookup=buildTimeline(eligible);
    const controls=control.rows['bo'+bestOf];
    const byId=new Map(controls.map(c=>[c.id,c]));
    assert.equal(byId.size,controls.length);
    assert.equal(byId.size,targets.length);
    const rows=targets.map(t=>{
      const c=byId.get(t.id);
      assert(c && c.edition===t.league && ['A','B'].includes(c.winner));
      assert(Number.isFinite(c.probabilityA) && c.probabilityA>=0 && c.probabilityA<=1);
      const {used,ratings,probability}=lookup(t.keys,t.cutoff);
      assert.deepEqual(used.map(side=>side.toSorted()),t.frozen.map(side=>side.toSorted()),'history differs for '+t.id);
      return {id:t.id,league:t.league,cutoff:t.cutoff,keys:t.keys,depth:used.map(side=>side.length),ratings,
        fiveProbability:probability,playerProbability:c.probabilityA,winner:c.winner};
    });
    const byDepth=Object.fromEntries(thresholds.map(n=>[n,compare(rows,n)]));
    for (const n of thresholds) assert.equal(byDepth[n].eligible,history.formats[bestOf].all.frozen.bothAtLeast[n]);
    formats[bestOf]={targets:rows.length,historySeries:eligible.length,byDepth,
      byLeague:Object.fromEntries([...Map.groupBy(rows,r=>r.league)].map(([k,group])=>[k,compare(group,1)])),rows};
  }
  return {format:'series-five-elo-v1',registration:'e8ffaee',purpose:'development_only',independent:false,deployable:false,
    availability:history.availability,inputs:{...inputs,native:history.inputs.native},recipe,thresholds,formats};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const report=await run(), bytes=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
