import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned,sha} from './bo3-premier-details.mjs';

const input=['.tools/s309-bo3-rematch-adjustment-r1.json','c369ae163162381df6f57145f5cfa28dd605b7ac341c92899447ec4a5efab1ea'];
const bands=[50,60,70,80,90];
const fields=['accuracy','meanFavorite','brier','logLoss'];

export function bandOf(p) {
  assert(Number.isFinite(p) && p>=0 && p<=1);
  const favorite=Math.max(p,1-p);
  return bands.findLast(lower=>favorite>=lower/100);
}

function summarize(rows) {
  const {n,correct,accuracy,brier,logLoss,ties}=forecastMetrics(rows.map(r=>({
    probability:r.control,teamAWon:r.winner==='A'
  })));
  assert.equal(ties,0,'parent cohort has no tied favorites');
  const meanFavorite=n?rows.reduce((sum,r)=>sum+Math.max(r.control,1-r.control),0)/n:null;
  return {n,correct,meanFavorite,accuracy,brier,logLoss};
}

function split(rows) {
  return {
    covered:summarize(rows.filter(r=>r.prior.length)),
    other:summarize(rows.filter(r=>!r.prior.length))
  };
}

export function compareStrata(rows) {
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  assert(rows.every(r=>['A','B'].includes(r.winner)));
  const cells=[];
  for (const [league,edition] of Map.groupBy(rows,r=>r.league)) {
    const groups=Map.groupBy(edition,r=>bandOf(r.control));
    for (const lower of bands) {
      const group=groups.get(lower)??[];
      cells.push({league,lower,ids:group.map(r=>r.id),...split(group)});
    }
  }
  function standardized(strata) {
    const common=strata.filter(c=>c.covered.n && c.other.n);
    const coveredN=common.reduce((sum,c)=>sum+c.covered.n,0);
    const otherN=common.reduce((sum,c)=>sum+c.other.n,0);
    const values={};
    for (const field of fields) {
      const weighted=side=>coveredN?common.reduce((sum,c)=>sum+c.covered.n*c[side][field],0)/coveredN:null;
      const covered=weighted('covered'),other=weighted('other');
      values[field]={covered,other,difference:coveredN?covered-other:null};
    }
    return {commonCells:common.length,coveredN,otherN,values};
  }
  const byLeague=Object.fromEntries([...Map.groupBy(cells,c=>c.league)].map(([id,group])=>[id,standardized(group)]));
  return {raw:split(rows),standardized:standardized(cells),byLeague,cells};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const parent=await pinned(...input);
  assert.equal(parent.purpose,'development_only');
  const comparison=compareStrata(parent.rows);
  assert.deepEqual([comparison.raw.covered.n,comparison.raw.other.n],[46,82]);
  const report={format:'bo3-rematch-strata-v1',registration:'e9fcdf0',purpose:parent.purpose,availability:parent.availability,
    independent:false,deployable:false,input,bands,weight:'covered_count_in_common_cell',...comparison};
  const body=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify({raw:report.raw,standardized:report.standardized,byLeague:report.byLeague}));
}
