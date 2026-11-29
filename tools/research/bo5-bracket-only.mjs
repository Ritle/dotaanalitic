import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {chronological} from './bo5-temporal-bracket.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

const parent=['.tools/s3-09-bo5-temporal-bracket.json','20fb9d62eb47507d36a473ca189587437ac2fc15bf1dcf61d4d318284c5e7235'];
const methods=['neutral','elo','byStage','bracketOnly'];
const favorite=p=>p===0.5?null:p>0.5?'upper':'lower';

function metrics(rows) {
  return Object.fromEntries(methods.map(method=>{
    const {reliability,...result}=forecastMetrics(rows.map(row=>({
      probability:row.probabilities[method],teamAWon:row.upperWon})));
    return [method,result];
  }));
}

export function bracketReplay(observations,clocks) {
  const outcomes=new Map(observations.map(r=>[r.series,r.upperWon]));
  // Neutralise Elo on the entire chronological replay, including the training rows.
  return chronological(observations.map(row=>({...row,elo:0.5})),clocks).map(row=>{
    const upperWins=row.stageTraining.filter(id=>outcomes.get(id)).length;
    const n=row.stageTraining.length;
    const bracketOnly=upperWins*2===n?0.5:row.probabilities.byStage;
    return {...row,upperWins,lowerWins:n-upperWins,bracketOnly};
  });
}

export function compareBracketOnly(frozen,clocks) {
  const originals=new Map(frozen.map(row=>[row.series,row]));
  const rows=bracketReplay(frozen,clocks).map(row=>{
    const original=originals.get(row.series);
    assert.deepEqual(row.stageTraining.toSorted(),original.stageTraining.toSorted(),'stage cohort mismatch');
    const {upperWins,lowerWins,bracketOnly}=row;
    const {neutral,elo,byStage}=original.probabilities;
    assert(neutral===0.5 && elo===original.elo);
    const bracketPick=favorite(bracketOnly), ratingPick=favorite(byStage);
    return {series:row.series,edition:row.edition,group:row.group,stage:row.stage,start:row.start,
      stageTraining:original.stageTraining,upperWins,lowerWins,upperWon:row.upperWon,
      probabilities:{neutral,elo,byStage,bracketOnly},bracketPick,ratingPick};
  });
  const bothPick=rows.filter(r=>r.bracketPick && r.ratingPick);
  const opposite=bothPick.filter(r=>r.bracketPick!==r.ratingPick);
  return {rows,all:metrics(rows),withHistory:metrics(rows.filter(r=>r.stageTraining.length)),
    bothPick:metrics(bothPick),opposite:metrics(opposite),oppositeSeries:opposite.map(r=>r.series),
    byStage:Object.fromEntries(['main','qualifier'].map(stage=>[stage,metrics(rows.filter(r=>r.stage===stage))]))};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && extra.length===0,'expected a new report path');
  const source=await pinned(...parent);
  assert(source.format==='bo5-temporal-bracket-v1' && source.penalty===4 &&
    source.independent===false && source.deployable===false && source.rows.length===18);
  const result=compareBracketOnly(source.rows,source.clocks);
  for(const method of ['neutral','elo','byStage']) assert.deepEqual(result.all[method],source.metrics[method]);
  const bytes=JSON.stringify({format:'bo5-bracket-only-v1',registration:'7317fd6',independent:false,deployable:false,
    penalty:source.penalty,inputs:{parent},...result},null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
