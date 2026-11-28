import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned,sha} from './bo3-premier-details.mjs';

const parent=['.tools/s3-09-series-five-elo.json','182ebe7c6bdc28be9bc3e0db2a21f19742206fcca788f774f0f15d7c4b4f1aa0'];
const fiveWeight=0.25;
const valid=p=>Number.isFinite(p) && p>=0 && p<=1;
const favorite=p=>p===0.5?'tie':p>0.5?'A':'B';

export function project(row) {
  const {id,league,cutoff,depth,winner,playerProbability,fiveProbability}=row;
  assert(depth.length===2 && depth.every(n=>Number.isSafeInteger(n) && n>=0));
  assert(valid(playerProbability) && ['A','B'].includes(winner));
  const eligible=depth.every(n=>n>0);
  assert(eligible?valid(fiveProbability):fiveProbability===null);
  return {id,league,cutoff,depth,winner,players:playerProbability,five:fiveProbability,
    blend:eligible?(1-fiveWeight)*playerProbability+fiveWeight*fiveProbability:null,
    shrunk:(1-fiveWeight)*playerProbability+fiveWeight*0.5,neutral:0.5};
}

export function compare(rows,threshold) {
  const paired=rows.filter(r=>r.depth.every(n=>n>=threshold));
  const scores=Object.fromEntries(['players','neutral','shrunk','blend'].map(k=>[k,
    forecastMetrics(paired.map(r=>({probability:r[k],teamAWon:r.winner==='A'})))]));
  const deltas=Object.fromEntries(['players','neutral','shrunk'].map(k=>[k,Object.fromEntries(
    ['brier','logLoss'].map(m=>[m,paired.length?scores.blend[m]-scores[k][m]:null]))]));
  const improves=k=>deltas[k].brier<0 && deltas[k].logLoss<0;
  const changed=paired.filter(r=>favorite(r.players)!==favorite(r.blend));
  return {n:paired.length,excluded:rows.length-paired.length,scores,deltas,
    beatsBothPrimaryControls:paired.length?improves('players') && improves('neutral'):null,
    beatsShrinkage:paired.length?improves('shrunk'):null,
    changedFavorites:{n:changed.length,previousCorrect:changed.filter(r=>favorite(r.players)===r.winner).length,
      newCorrect:changed.filter(r=>favorite(r.blend)===r.winner).length}};
}

async function run() {
  const source=await pinned(...parent);
  assert(source.format==='series-five-elo-v1' && source.purpose==='development_only' && source.independent===false);
  const formats={};
  for(const bestOf of [3,5]) {
    const cohort=source.formats[bestOf], rows=cohort.rows.map(project);
    assert.equal(new Set(rows.map(r=>r.id)).size,cohort.targets);
    assert.equal(rows.length,cohort.targets);
    const byDepth=Object.fromEntries([1,3,5].map(n=>[n,compare(rows,n)]));
    const byLeague=Object.fromEntries([...Map.groupBy(rows,r=>r.league)].map(([id,group])=>[id,compare(group,1)]));
    for(const [summary,reference] of [[byDepth,cohort.byDepth],[byLeague,cohort.byLeague]]) {
      for(const [k,r] of Object.entries(summary)) {
        const {ece,...control}=reference[k].players;
        assert.deepEqual(r.scores.players,control,'frozen control mismatch');
        assert.equal(r.n,reference[k].eligible);
      }
    }
    formats[bestOf]={targets:rows.length,byDepth,byLeague,rows};
  }
  assert.deepEqual([formats[3].byDepth[1].n,formats[5].byDepth[1].n],[82,20]);
  return {format:'series-five-blend-v1',registration:'faa54c4',purpose:'development_only',independent:false,deployable:false,
    availability:source.availability,parent,fiveWeight,formats};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
