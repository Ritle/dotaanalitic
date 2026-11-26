import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {scoreDirectEloBO3,specification} from './direct-elo-bo3-spec.mjs';

export const specSha256='2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f';
const {z}=createRequire(new URL('../../packages/contracts/package.json',import.meta.url))('zod');
const id=z.string().regex(/^[1-9]\d*$/);
const bySeriesId=(a,b)=>BigInt(a.seriesId)<BigInt(b.seriesId)?-1:BigInt(a.seriesId)>BigInt(b.seriesId)?1:0;
const utc=z.iso.datetime({precision:3});
const key={seriesId:id,editionId:id};
const schema=z.object({
  format:z.literal('synthetic-direct-elo-bo3-input-v1'),syntheticOnly:z.literal(true),
  bestOf:z.literal(3),tier:z.literal(1),inventoryComplete:z.boolean(),
  rows:z.array(z.discriminatedUnion('status',[
    z.object({...key,status:z.literal('ready'),startedAt:utc,completedAt:utc,
      difference:z.number(),teamAWon:z.boolean()}).strict(),
    z.object({...key,status:z.literal('unavailable'),reason:z.string().min(1)}).strict()
  ]))
}).strict();

export async function frozenSpec() {
  const bytes=await readFile(new URL('../../docs/evidence/s3-09-direct-elo-bo3-spec.json',import.meta.url));
  assert.equal(createHash('sha256').update(bytes).digest('hex'),specSha256);
  const spec=await specification();
  assert.equal(JSON.stringify(spec,null,2)+'\n',bytes.toString(),'candidate specification mismatch');
  return spec;
}

export function demoInput() {
  // Each group of ten has exactly nine favourite wins; both sides are represented.
  const rows=Array.from({length:400},(_,i)=>{
    const favouriteA=Math.floor(i/10)%2===0;
    return {seriesId:String(i+1),editionId:String(1+Math.floor(i/200)),status:'ready',
      startedAt:new Date(Date.UTC(2025,0,1,i)).toISOString(),completedAt:new Date(Date.UTC(2025,0,1,i+1)).toISOString(),
      difference:(favouriteA?1:-1)*400*Math.log10(9),teamAWon:favouriteA===(i%10!==0)};
  });
  return {format:'synthetic-direct-elo-bo3-input-v1',syntheticOnly:true,bestOf:3,tier:1,inventoryComplete:true,rows};
}

function observation(row,edges) {
  const scores=scoreDirectEloBO3(3,{status:'ready',features:{eloDifference:row.difference}});
  const loss=probability=>forecastMetrics([{probability,teamAWon:row.teamAWon}]);
  const direct=loss(scores.directElo),constant=loss(scores.constant),iid=loss(scores.iidBO3);
  const upper=edges.findIndex(edge=>edge>scores.directElo);
  const bin=upper===-1?edges.length-2:upper-1;
  return {bin,residual:scores.directElo-Number(row.teamAWon),brier:direct.brier,logLoss:direct.logLoss,
    constantBrier:direct.brier-constant.brier,constantLogLoss:direct.logLoss-constant.logLoss,
    iidBrier:direct.brier-iid.brier,iidLogLoss:direct.logLoss-iid.logLoss};
}

function mulberry32(seed) {
  let state=seed>>>0;
  return ()=>{
    state=(state+0x6D2B79F5)>>>0;
    let t=Math.imul(state^(state>>>15),state|1);
    t^=t+Math.imul(t^(t>>>7),t|61);
    return ((t^(t>>>14))>>>0)/4294967296;
  };
}
const pairedKeys=['constantBrier','constantLogLoss','iidBrier','iidLogLoss'];
const mean=(rows,key)=>rows.reduce((sum,row)=>sum+row[key],0)/rows.length;
const ece=(bins,n)=>bins.reduce((sum,value)=>sum+Math.abs(value),0)/n;

function bootstrap(rows,policy) {
  const {seed,pairedDraws,upperQuantile}=policy.bootstrap;
  const random=mulberry32(seed),n=rows.length;
  const values=Object.fromEntries([...pairedKeys,'ece'].map(key=>[key,[]]));
  for(let draw=0;draw<pairedDraws;draw++){
    const totals={constantBrier:0,constantLogLoss:0,iidBrier:0,iidLogLoss:0};
    const bins=new Float64Array(policy.bins.length-1);
    for(let i=0;i<n;i++){
      const row=rows[Math.floor(random()*n)];
      for(const key of pairedKeys) totals[key]+=row[key];
      bins[row.bin]+=row.residual;
    }
    for(const key of pairedKeys) values[key].push(totals[key]/n);
    values.ece.push(ece(bins,n));
  }
  const index=(pairedDraws-1)*upperQuantile,lower=Math.floor(index);
  return Object.fromEntries(Object.entries(values).map(([key,sorted])=>{
    sorted.sort((a,b)=>a-b);
    return [key,sorted[lower]+(index-lower)*(sorted[Math.ceil(index)]-sorted[lower])];
  }));
}

const operators={'<':(a,b)=>a<b,'<=':(a,b)=>a<=b,'>=':(a,b)=>a>=b};
export function thresholdCheck(code,actual,operator,threshold) {
  assert(Object.hasOwn(operators,operator) && Number.isFinite(threshold));
  return {code,actual,operator,threshold,passed:Number.isFinite(actual) && operators[operator](actual,threshold)};
}

export async function assessSynthetic(raw) {
  const input=schema.parse(raw),spec=await frozenSpec(),policy=spec.evaluation;
  assert.equal(new Set(input.rows.map(r=>r.seriesId)).size,input.rows.length,'duplicate series');
  assert(input.rows.every(r=>!spec.scope.excludedDevelopmentEditionIds.includes(r.editionId)),'development edition');
  const ready=input.rows.filter(row=>row.status==='ready');
  for(const row of ready) {
    assert(row.startedAt<row.completedAt && row.completedAt<spec.scope.completedBefore,'series timing');
  }
  ready.sort((a,b)=>a.startedAt.localeCompare(b.startedAt)||bySeriesId(a,b));
  const n=ready.length,played=input.rows.length,split=Math.floor(n/2),checks=[];
  function check(code,actual,operator,threshold) {
    checks.push(thresholdCheck(code,actual,operator,threshold));
  }
  const report=status=>({format:'direct-elo-bo3-rehearsal-v1',syntheticOnly:true,specSha256,deployable:false,
    activationAllowed:false,status,played,scored:n,excluded:input.rows.filter(r=>r.status==='unavailable').sort(bySeriesId),
    checks,reasons:checks.filter(c=>!c.passed).map(c=>c.code)});
  check('COMPLETE_INVENTORY',Number(input.inventoryComplete),'>=',1);
  check('SCORED_SERIES',n,'>=',policy.minimumSeriesPerFormat);
  check('SCORED_EDITIONS',new Set(ready.map(r=>r.editionId)).size,'>=',policy.minimumEventsPerFormat);
  check('COVERAGE',played?n/played:null,'>=',policy.minimumCoverage);
  check('MINIMUM_HALF',split,'>=',50);
  if(checks.some(c=>!c.passed)) return report('insufficient_evidence');

  const rows=ready.map(row=>observation(row,policy.bins));
  const bins=new Float64Array(policy.bins.length-1);
  for(const row of rows) bins[row.bin]+=row.residual;
  const upper=bootstrap(rows,policy);
  check('BRIER',mean(rows,'brier'),'<=',policy.maximumBrier);
  check('LOG_LOSS',mean(rows,'logLoss'),'<=',policy.maximumLogLoss);
  check('MEAN_BIAS',Math.abs(mean(rows,'residual')),'<=',policy.maximumMeanProbabilityBias);
  check('ECE',ece(bins,n),'<=',policy.maximumEce);
  check('ECE_UPPER95',upper.ece,'<=',policy.maximumEceUpper95);
  for(const key of pairedKeys) {
    const rule=key.startsWith('iid')?policy.pairedUpper95.iidBO3:policy.pairedUpper95.constant;
    check(key+'Upper95',upper[key],rule.operator,rule.threshold);
  }
  for(const [label,half] of [['FIRST',rows.slice(0,split)],['SECOND',rows.slice(split)]]) {
    check(label+'_BRIER_DELTA',mean(half,'constantBrier'),'<=',0.02);
    check(label+'_LOG_LOSS_DELTA',mean(half,'constantLogLoss'),'<=',0.04);
  }
  return report(checks.every(c=>c.passed)?'passed':'failed');
}
