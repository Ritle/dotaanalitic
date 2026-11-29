import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {bandOf,compareStrata} from './bo3-rematch-strata.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

const inputs={
  series:['.tools/s309-bo3-rematch-adjustment-r1.json','c369ae163162381df6f57145f5cfa28dd605b7ac341c92899447ec4a5efab1ea'],
  strata:['.tools/s309-bo3-rematch-strata-r1.json','5691e784f77e16543a5a690435075eec79775620d73e4178ca2a37ed7f9dfbd5']
};
const fields=['accuracy','meanFavorite','brier','logLoss'];
function sum(rows,fn) {
  return rows.reduce((total,row)=>total+fn(row),0);
}

export function observations(rows) {
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  return rows.map(r=>{
    const accounts=r.keys.map(key=>key.split('/').sort());
    assert(accounts.length===2 && accounts.every(team=>team.length===5));
    assert.equal(new Set(accounts.flat()).size,10);
    assert(['A','B'].includes(r.winner));
    const pair=accounts.map(team=>team.join('/')).sort().join('|');
    const {accuracy,brier,logLoss}=forecastMetrics([{probability:r.control,teamAWon:r.winner==='A'}]);
    assert(accuracy!==null,'baseline cohort has no tied favorites');
    return {id:r.id,pair,cell:r.league+'/'+bandOf(r.control),covered:r.prior.length>0,
      accuracy,brier,logLoss,meanFavorite:Math.max(r.control,1-r.control)};
  });
}

export function pairComparison(rows) {
  const common=[...Map.groupBy(rows,r=>r.cell).values()].filter(group=>
    group.some(r=>r.covered) && group.some(r=>!r.covered));
  const eligible=common.flat();
  const groups=Map.groupBy(eligible,r=>r.pair);
  const weight=r=>1/groups.get(r.pair).length;
  const standardizedWeight=new Map();
  for (const group of common) {
    const coveredMass=sum(group.filter(r=>r.covered),weight);
    const otherMass=sum(group.filter(r=>!r.covered),weight);
    for (const r of group) standardizedWeight.set(r.id,weight(r)*(r.covered?1:coveredMass/otherMass));
  }
  const covered=eligible.filter(r=>r.covered),other=eligible.filter(r=>!r.covered);
  function compare(getWeight) {
    const totals=[sum(covered,getWeight),sum(other,getWeight)];
    return Object.fromEntries(fields.map(field=>{
      const [a,b]=[covered,other].map((side,i)=>totals[i]?sum(side,r=>getWeight(r)*r[field])/totals[i]:null);
      return [field,{covered:a,other:b,difference:a===null?null:a-b}];
    }));
  }
  return {commonCells:common.length,covered:covered.length,other:other.length,pairs:groups.size,
    equalPair:compare(weight),standardized:compare(r=>standardizedWeight.get(r.id))};
}

export function sensitivity(rows) {
  const all=observations(rows);
  const omitted=[...Map.groupBy(all,r=>r.pair)].map(([pair,group])=>{
    const result=pairComparison(all.filter(r=>r.pair!==pair));
    return {pair,excluded:group.map(r=>r.id),result};
  });
  return {full:pairComparison(all),omitted};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const [parent,strata]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  assert.deepEqual(compareStrata(parent.rows).standardized,strata.standardized);
  const result=sensitivity(parent.rows);
  assert.deepEqual([result.full.covered,result.full.other,result.full.commonCells],[46,76,9]);
  const report={format:'bo3-pair-sensitivity-v1',purpose:'development_only',independent:false,deployable:false,
    availability:parent.availability,registration:'830a503',inputs,seriesWeighted:strata.standardized,...result};
  const body=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(result.full));
}
