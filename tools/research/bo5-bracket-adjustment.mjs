import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned,sha} from './bo3-premier-details.mjs';

const inputs={
  brackets:['.tools/s3-09-bo5-bracket-gaps.json','c1d238e73ed7569269167ad3146ad2f5b7a67d661d25fee2691706ad1e04e2ed'],
  history:['.tools/s3-09-bo5-history-replay.json','bf1d9645f3c8d2686bb84a6820e99a174ed73321bfcf3d491af7d699f8eeb90a']
};
const stages=['main','qualifier'];
const methods=['neutral','elo','pooled','byStage'];
const penalty=4;
const relatedEditions={
  '19090':'19422',
  '19245':'19435','19246':'19435','19247':'19435','19248':'19435'
};

function logit(p){
  assert(Number.isFinite(p) && p>0 && p<1,'expected probability inside (0, 1)');
  return Math.log(p)-Math.log1p(-p);
}
const sigmoid=value=>1/(1+Math.exp(-value));

export function fitOffset(training){
  if(!training.length) return 0;
  const values=training.map(row=>{
    assert.equal(typeof row.upperWon,'boolean');
    return {logOdds:logit(row.elo),outcome:Number(row.upperWon)};
  });
  // Derivative of sum of binary log losses plus (penalty / 2) * offset².
  // The data term is bounded by the number of training observations.
  const bound=training.length/penalty;
  let left=-bound, right=bound;
  for(let i=0;i<60;i++){
    const offset=(left+right)/2;
    const derivative=values.reduce((sum,observation)=>
      sum+sigmoid(observation.logOdds+offset)-observation.outcome,penalty*offset);
    if(derivative<0) left=offset;
    else right=offset;
  }
  return (left+right)/2;
}

function metrics(rows,method) {
  const {reliability,...result}=forecastMetrics(rows.map(row=>
    ({probability:row.probabilities[method],teamAWon:row.upperWon})));
  return result;
}
export const tally=rows=>Object.fromEntries(methods.map(method=>[method,metrics(rows,method)]));

export function switches(rows,method){
  return rows.flatMap(row=>{
    const before=Math.sign(row.probabilities.elo-0.5);
    const after=Math.sign(row.probabilities[method]-0.5);
    if(before*after!==-1) return [];
    return [{series:row.series,edition:row.edition,stage:row.stage,before:before>0?'upper':'lower',
      after:after>0?'upper':'lower',elo:row.probabilities.elo,adjusted:row.probabilities[method],
      correct:(after>0)===row.upperWon}];
  });
}

export function evaluate(observations){
  assert.equal(new Set(observations.map(r=>r.series)).size,observations.length);
  assert(observations.every(r=>stages.includes(r.stage) && r.group && typeof r.upperWon==='boolean'));
  const groups=Map.groupBy(observations,row=>row.group);
  assert(groups.size>1);
  const rows=[],folds=[];
  for(const [group,test] of groups){
    const training=observations.filter(row=>row.group!==group);
    const offsets={pooled:fitOffset(training),...Object.fromEntries(stages.map(stage=>
      [stage,fitOffset(training.filter(row=>row.stage===stage))]))};
    const tested=test.map(({elo,...row})=>{
      const logOdds=logit(elo);
      return {...row,probabilities:{neutral:0.5,elo,pooled:sigmoid(logOdds+offsets.pooled),
        byStage:sigmoid(logOdds+offsets[row.stage])}};
    });
    rows.push(...tested);
    folds.push({group,trainingSeries:training.map(row=>row.series),testSeries:test.map(row=>row.series),
      trainingCounts:Object.fromEntries(stages.map(stage=>[stage,training.filter(row=>row.stage===stage).length])),
      offsets,metrics:tally(tested)});
  }
  return {folds,rows,metrics:tally(rows),byStage:Object.fromEntries(stages.map(stage=>
    [stage,tally(rows.filter(row=>row.stage===stage))])),switches:Object.fromEntries(
    ['pooled','byStage'].map(method=>[method,switches(rows,method)]))};
}

async function run(){
  const [brackets,history]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  const eloBySeries=new Map(history.rows.map(row=>[row.id,row]));
  assert.equal(eloBySeries.size,history.rows.length);
  const paired=brackets.rows.filter(row=>row.probabilityUpper!==null);
  assert.equal(paired.length,18);
  const observations=paired.map(row=>{
    const source=eloBySeries.get(row.series);
    assert(source && source.edition===row.edition && row.completedBeforeFinal);
    assert(row.winner===row.upper || row.winner===row.lower);
    return {series:row.series,edition:row.edition,league:source.league,stage:row.stage,
      group:relatedEditions[source.league]??source.league,elo:row.probabilityUpper,upperWon:row.winner===row.upper};
  });
  const result=evaluate(observations);
  assert.equal(result.folds.length,13);
  assert.equal(result.metrics.elo.correct,brackets.summary.paired.eloCorrect);
  return {format:'bo5-bracket-adjustment-v1',registration:'f359516',inputs,independent:false,deployable:false,
    protocol:'retrospective_leave_one_edition_out',penalty,relatedEditions,...result};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
