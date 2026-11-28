import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {pinned,sha} from './bo3-premier-details.mjs';

const pins = {
  bo3Form:['.tools/s3-09-bo3-recent-form.json','5cd5f0218aad7d96fa1b683ed2146a579a82731a3b83b862d8b0345e16dc5b92'],
  bo3Elo:['docs/evidence/s3-09-bo3-rolling-development.json','c4db0ad833213b65e3c8c4b5d8e16e78628b54091e2387c7750ba600b2afbf02'],
  bo5Form:['.tools/bo5-form-first.json','260e0567f180c5710804114be347000e4bb44b31cb98dfbe266af4a5d09fae76'],
  bo5Elo:['.tools/bo5-unified-23.json','c488d9a580aa115ade8cfe680143386d6ff7392413b294c1d175d3f240218f61']
};
const edges = [0.50,0.55,0.65,0.75,1];
const fields = ['meanProbability','winRate','overconfidence','brier','logLoss'];

// The frozen BO5 report stores the series probability. Its map-to-series link is strictly increasing.
export function directBo5(q) {
  assert(Number.isFinite(q) && q>=0 && q<=1);
  if ([0,0.5,1].includes(q)) return q;
  let low=0,high=1;
  for(let i=0;i<60;i++) {
    const mid=(low+high)/2;
    if(seriesCandidateProbability(mid,5)<q) low=mid;
    else high=mid;
  }
  const p=(low+high)/2;
  assert(Math.abs(seriesCandidateProbability(p,5)-q)<1e-14);
  return p;
}

function metrics(rows) {
  const {n,brier,logLoss}=forecastMetrics(rows.map(r=>({probability:r.confidence,teamAWon:r.won})));
  const wins=rows.filter(r=>r.won).length;
  const meanProbability=n ? rows.reduce((sum,r)=>sum+r.confidence,0)/n : null;
  const winRate=n ? wins/n : null;
  return {n,wins,meanProbability,winRate,overconfidence:n?meanProbability-winRate:null,brier,logLoss};
}
function split(rows) {
  return {agree:metrics(rows.filter(r=>r.agree)),disagree:metrics(rows.filter(r=>!r.agree))};
}
export function calibration(rows) {
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length,'duplicate series');
  const included=[];
  for(const r of rows) {
    assert(Number.isFinite(r.probabilityA)&&r.probabilityA>=0&&r.probabilityA<=1);
    assert(['A','B'].includes(r.winner) && ['A','B','tie',null].includes(r.playerFavorite));
    const side=r.probabilityA===0.5?'tie':r.probabilityA>0.5?'A':'B';
    assert.equal(side,r.eloFavorite,'orientation mismatch');
    if(side==='tie' || !['A','B'].includes(r.playerFavorite)) continue;
    included.push({confidence:Math.max(r.probabilityA,1-r.probabilityA),won:side===r.winner,agree:side===r.playerFavorite});
  }
  const bins=edges.slice(0,-1).map((low,i)=>{
    const high=edges[i+1];
    return {low,high,...split(included.filter(r=>r.confidence>=low&&(r.confidence<high||high===1)))};
  });
  assert.equal(bins.reduce((n,b)=>n+b.agree.n+b.disagree.n,0),included.length);
  const shared=bins.filter(b=>b.agree.n&&b.disagree.n);
  const commonN=shared.reduce((sum,b)=>sum+b.agree.n+b.disagree.n,0);
  function weighted(group) {
    return Object.fromEntries(fields.map(field=>[field,commonN?
      shared.reduce((sum,b)=>sum+(b.agree.n+b.disagree.n)*b[group][field],0)/commonN:null]));
  }
  return {series:rows.length,excluded:rows.length-included.length,pooled:split(included),bins,
    standardized:{commonN,agree:weighted('agree'),disagree:weighted('disagree')}};
}

export function joinedInputs({bo3Form,bo3Elo,bo5Form,bo5Elo}) {
  assert.equal(bo3Form.parentSha,pins.bo3Elo[1]);
  assert.equal(bo5Form.parentSha,pins.bo5Elo[1]);
  const byNode=new Map(bo3Elo.rows.map(r=>[r.edition+'/'+r.nodeId,r]));
  assert.equal(byNode.size,bo3Elo.rows.length,'duplicate BO3 node');
  assert.equal(byNode.size,bo3Form.rows.length);
  const bo3=[],bo3Conditional=[];
  for(const f of bo3Form.rows) {
    const key=f.edition+'/'+f.nodeId, e=byNode.get(key);
    assert(e && byNode.delete(key));
    assert.equal(f.seriesId,e.seriesId);
    assert.equal(!!f.baseline,Number.isFinite(e.baseline?.difference));
    if(!f.baseline) continue;
    assert.equal(typeof e.teamAWon,'boolean');
    assert.equal(f.winner,e.teamAWon?'A':'B');
    for(const [mode,output] of [['baseline',bo3],['conditional',bo3Conditional]]) {
      assert(Number.isFinite(e[mode].difference));
      output.push({id:f.seriesId,edition:f.edition,winner:f.winner,eloFavorite:f[mode].eloFavorite,
        playerFavorite:f[mode].playerFavorite,probabilityA:eloLink(e[mode].difference)});
    }
  }
  assert.equal(byNode.size,0);
  const finals=new Map(bo5Elo.finals.map(r=>[r.id,r]));
  assert.equal(finals.size,bo5Elo.finals.length,'duplicate BO5 meeting');
  const bo5=bo5Form.rows.map(f=>{
    const e=finals.get(f.id);
    assert(e && finals.delete(f.id));
    for(const k of ['league','teamAId','teamBId','start']) assert.equal(f[k],e[k]);
    assert.equal(typeof e.teamAWon,'boolean');
    assert.equal(f.winner,e.teamAWon?'A':'B');
    return {id:f.id,edition:f.league,winner:f.winner,eloFavorite:f.eloFavorite,
      playerFavorite:f.playerFavorite,probabilityA:e.researchSeriesProbability};
  });
  assert.equal(finals.size,0);
  return {bo3,bo5,bo3Conditional,bo5Direct:bo5.map(r=>({...r,probabilityA:directBo5(r.probabilityA)}))};
}

async function main(out) {
  const inputs=Object.fromEntries(await Promise.all(Object.entries(pins).map(async ([k,v])=>[k,await pinned(...v)])));
  const groups=joinedInputs(inputs);
  const results=Object.fromEntries(Object.entries(groups).map(([k,rows])=>[k,calibration(rows)]));
  for(const [key,n,correct] of [['bo3',128,82],['bo3Conditional',128,83],['bo5',23,10],['bo5Direct',23,10]]) {
    const r=results[key];
    assert.equal(r.series,n);
    assert.equal(r.excluded,0);
    assert.equal(r.pooled.agree.wins+r.pooled.disagree.wins,correct);
  }
  const controls={bo3:inputs.bo3Elo.pooled.pairedScores.baseline,
    bo3Conditional:inputs.bo3Elo.pooled.pairedScores.conditional,bo5:inputs.bo5Elo.groups.all.evaluated};
  for(const [key,control] of Object.entries(controls)) {
    const {agree,disagree}=results[key].pooled;
    for(const metric of ['brier','logLoss']) {
      const combined=(agree.n*agree[metric]+disagree.n*disagree[metric])/control.n;
      assert(Math.abs(combined-control[metric])<1e-12,'frozen probability metric mismatch: '+key);
    }
  }
  const report={format:'series-form-calibration-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'3c017ff',inputs:pins,edges,results,rows:groups};
  const bytes=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out&&!extra.length,'expected new report path');
  await main(out);
}
