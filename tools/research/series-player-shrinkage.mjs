import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned,sha} from './bo3-premier-details.mjs';

const parent=['.tools/s3-09-series-five-blend.json','923b80fe67c8b115ecda99776e4f1afbee1292bd853142988d1048493b8a4d2d'];
const methods=['players','shrunk','neutral'];

function score(rows) {
  const scores=Object.fromEntries(methods.map(k=>[k,
    forecastMetrics(rows.map(r=>({probability:r[k],teamAWon:r.winner==='A'})))]));
  const deltas=Object.fromEntries(['players','neutral'].map(k=>[k,Object.fromEntries(
    ['brier','logLoss'].map(metric=>[metric,rows.length?scores.shrunk[metric]-scores[k][metric]:null]))]));
  const beatsBoth=rows.length?Object.values(deltas).every(d=>d.brier<0 && d.logLoss<0):null;
  return {n:rows.length,scores,deltas,beatsBoth};
}

// The previous experiment required a completed series on BOTH sides. A single
// zero therefore belongs to the complement, even if the other five has history.
export function splitAndScore(rows) {
  const paired=[], missing=[];
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length,'duplicate target');
  for (const r of rows) {
    assert(['A','B'].includes(r.winner) && Number.isFinite(r.players) && r.players>=0 && r.players<=1);
    assert.equal(r.neutral,0.5);
    assert.equal(r.shrunk,0.75*r.players+0.125,'fixed transformation mismatch');
    assert.equal(Math.sign(r.shrunk-0.5),Math.sign(r.players-0.5),'favorite changed');
    assert(r.depth.length===2 && r.depth.every(n=>Number.isSafeInteger(n) && n>=0));
    (r.depth.includes(0)?missing:paired).push(r);
  }
  return {all:score(rows),paired:score(paired),missing:score(missing)};
}

function matchPrevious(actual,previous) {
  assert.equal(actual.n,previous.n);
  for (const k of methods) assert.deepEqual(actual.scores[k],previous.scores[k],k+' paired replay');
}

async function run() {
  const source=await pinned(...parent);
  assert(source.format==='series-five-blend-v1' && source.purpose==='development_only' && source.independent===false);
  const formats={};
  for (const bestOf of [3,5]) {
    const cohort=source.formats[bestOf];
    const rows=cohort.rows.map(({id,league,cutoff,depth,winner,players,shrunk,neutral})=>
      ({id,league,cutoff,depth,winner,players,shrunk,neutral}));
    const summary=splitAndScore(rows);
    const sizes=[summary.all.n,summary.paired.n,summary.missing.n];
    assert.deepEqual(sizes,bestOf===3?[128,82,46]:[23,20,3]);
    matchPrevious(summary.paired,cohort.byDepth[1]);
    const byLeague={};
    for (const [id,group] of Map.groupBy(rows,r=>r.league)) {
      byLeague[id]=splitAndScore(group);
      matchPrevious(byLeague[id].paired,cohort.byLeague[id]);
    }
    formats[bestOf]={summary,byLeague,rows};
  }
  return {format:'series-player-shrinkage-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'8184044',availability:source.availability,parent,neutralWeight:0.25,formats};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
