import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {priorRematches} from './bo3-rematch-coverage.mjs';

const inputs={
  history:['.tools/s3-09-series-five-history.json','d303a3815b8ebdeb9117fb1250196f6b17275ad7e7d69006e6cc7c2bc0828f5f'],
  coverage:['.tools/s309-bo3-exact-rematch-coverage-r1.json','8dced5f8f518145b7dd326aea316b09706df05aad3681eb852144e1e97bfc17d'],
  control:['.tools/s3-09-series-form-calibration.json','aa5a1502c647576665db1c66cb210f73d9f5615385c84b42cd105fcc2a9c504e']
};

export function adjustedProbability(p,wins,n) {
  assert(Number.isFinite(p) && p>=0 && p<=1);
  assert(Number.isSafeInteger(n) && Number.isSafeInteger(wins) && wins>=0 && wins<=n);
  if (!n) return p;
  const delta=(wins-n*p)/(n+8);
  return p+Math.max(-0.05,Math.min(0.05,delta));
}

export function wonPriorSeries(key,series) {
  const side=series.keys.indexOf(key);
  assert(side>=0 && series.teams.length===2 && series.teams.includes(series.winner));
  return series.teams[side]===series.winner;
}

export function compareAdjustment(rows) {
  function metrics(field) {
    const values=rows.map(r=>({probability:r[field],teamAWon:r.winner==='A'}));
    const {brier,logLoss,correct,ties}=forecastMetrics(values);
    return {brier,logLoss,correct,ties};
  }
  const control=metrics('control'),adjusted=metrics('adjusted');
  return {n:rows.length,control,adjusted,bothLower:rows.length>0 &&
    adjusted.brier<control.brier && adjusted.logLoss<control.logLoss};
}

export async function evaluate() {
  const [history,coverage,controls]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  assert.equal(coverage.inputSha256,inputs.history[1]);
  assert.deepEqual(history.inputs.bo3,controls.inputs.bo3Form);
  const targets=history.rows.filter(t=>t.bestOf===3);
  const excluded=new Set(targets.map(t=>t.league));
  const controlsById=new Map(controls.rows.bo3.map(r=>[r.id,r]));
  const priorById=new Map(history.accepted.map(s=>[s.id,s]));
  const coverageById=new Map(coverage.rows.map(r=>[r.id,r]));
  const rows=targets.map(target=>{
    const control=controlsById.get(target.id),covered=coverageById.get(target.id);
    assert.equal(control.edition,target.league);
    assert(['A','B'].includes(control.winner));
    assert.equal(covered.cutoff,target.cutoff);
    assert.equal(covered.pairKey,target.keys.toSorted().join('|'));
    const prior=priorRematches(target,history.accepted,excluded);
    assert.deepEqual(prior,covered.frozen);
    const wins=prior.filter(id=>wonPriorSeries(target.keys[0],priorById.get(id))).length;
    return {id:target.id,league:target.league,cutoff:target.cutoff,keys:target.keys,prior,wins,
      control:control.probabilityA,adjusted:adjustedProbability(control.probabilityA,wins,prior.length),
      winner:control.winner};
  });
  const paired=rows.filter(r=>r.prior.length>0);
  assert.deepEqual([rows.length,paired.length,excluded.size],[128,46,3]);
  function summarize(group) {
    return {all:compareAdjustment(group),covered:compareAdjustment(group.filter(r=>r.prior.length>0))};
  }
  const overall=summarize(rows);
  const editions=Object.fromEntries([...Map.groupBy(rows,r=>r.league)].map(([id,group])=>[id,summarize(group)]));
  const improvedEditions=Object.values(editions).filter(e=>e.all.bothLower).length;
  return {format:'bo3-rematch-adjustment-v1',registration:'b96f8e1',purpose:'development_only',
    independent:false,deployable:false,availability:history.availability,inputs,priorWeight:8,maxShift:0.05,
    overall,editions,improvedEditions,advanceToOtherDevelopmentEditions:
      overall.all.bothLower && overall.covered.bothLower && improvedEditions>=2,rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const report=await evaluate(),body=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify({overall:report.overall,editions:report.editions}));
}
