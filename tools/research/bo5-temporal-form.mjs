import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {adjusted} from './bo5-temporal-bracket.mjs';

const inputs = {
  form:['.tools/s3-09-bo5-paired-favorites.json','c0718668b783fae20ef49ba20ce04f849e9b0388d55d1ed8cde21dc72f8b37a7'],
  baseline:['.tools/s3-09-bo5-temporal-bracket.json','20fb9d62eb47507d36a473ca189587437ac2fc15bf1dcf61d4d318284c5e7235']
};
export const formPenalty = 4;

export function upperFormDifference(row) {
  const {A,B} = row.externalTeams;
  assert(A !== B && row.upper !== row.lower);
  assert.deepEqual([A,B].sort(),[row.upper,row.lower].sort());
  const scores = [row.teamA.playerScore,row.teamB.playerScore];
  assert(scores.every(v => Number.isFinite(v) && Math.abs(v) <= 1),'missing or invalid player form');
  return row.upper === A ? scores[0]-scores[1] : scores[1]-scores[0];
}

export function fitForm(training) {
  return fitFormWeight(training.map(({x,baseline,upperWon})=>({x,baseline,won:upperWon})));
}

export function fitFormWeight(training) {
  // At the unique minimum, |penalty * beta| <= sum |x| because |p-y| <= 1.
  let high = training.reduce((sum,row) => sum+Math.abs(row.x),0)/formPenalty;
  let low = -high;
  for (let i=0; i<60; i++) {
    const beta = (low+high)/2;
    const gradient = training.reduce((sum,row) =>
      sum+row.x*(adjusted(row.baseline,beta*row.x)-Number(row.won)),formPenalty*beta);
    if (gradient === 0) return beta;
    if (gradient < 0) low=beta;
    else high=beta;
  }
  return (low+high)/2;
}

export function evaluate(rows,clocks) {
  const byId = new Map(rows.map(row => [row.series,row]));
  assert.equal(byId.size,rows.length);
  for (const row of rows) {
    assert(['main','qualifier'].includes(row.stage) && typeof row.upperWon === 'boolean');
    assert(row.baseline>0 && row.baseline<1 && Number.isFinite(row.x) && Math.abs(row.x)<=2);
    assert(Object.hasOwn(clocks,row.group) && Number.isFinite(Date.parse(row.start)));
    const end = clocks[row.group].endedAt;
    assert(end === null || Date.parse(row.start)<Date.parse(end));
  }
  return rows.map(row => {
    const eligible = rows.filter(other => other.group!==row.group && other.stage===row.stage &&
      Date.parse(clocks[other.group].endedAt)<Date.parse(row.start));
    assert.deepEqual(eligible.map(other => other.series).sort(),row.stageTraining.toSorted(),
      'stage training differs from completed prior editions');
    const beta = fitForm(row.stageTraining.map(id => byId.get(id)));
    return {...row,beta,withForm:adjusted(row.baseline,beta*row.x)};
  });
}

function compare(rows) {
  function metrics(key) {
    const {reliability,...summary} = forecastMetrics(rows.map(row =>
      ({probability:row[key],teamAWon:row.upperWon})));
    return summary;
  }
  const baseline=metrics('baseline'), withForm=metrics('withForm');
  const switches=rows.filter(row => (row.baseline-0.5)*(row.withForm-0.5)<0).map(row => row.series);
  return {baseline,withForm,switches};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [output,...extra]=process.argv.slice(2);
  assert(output && !extra.length,'expected one new output path');
  const [form,baseline]=await Promise.all(Object.values(inputs).map(pin => pinned(...pin)));
  const brackets=await pinned(...form.sources.bracket);
  assert([form,baseline,brackets].every(report => report.independent===false && report.deployable===false));
  assert.deepEqual(form.sources.history,baseline.inputs.history);
  assert(form.availability===baseline.availability && form.lineupBasis===baseline.lineupBasis);
  const forms=new Map(form.rows.map(row => [row.series,row]));
  const routes=new Map(brackets.rows.map(row => [row.series,row]));
  assert.equal(forms.size,18);
  assert.equal(baseline.rows.length,forms.size);
  const observations=baseline.rows.map(source => {
    const row=forms.get(source.series), route=routes.get(source.series);
    assert(row && route && row.start===source.start && row.stage===source.stage && row.edition===source.edition);
    assert(row.upper===route.upper && row.lower===route.lower && row.winner===route.winner);
    assert(route.probabilityUpper===source.elo && (row.winner===row.upper)===source.upperWon);
    return {series:row.series,edition:row.edition,stage:row.stage,group:source.group,start:row.start,
      upper:row.upper,lower:row.lower,upperWon:source.upperWon,stageTraining:source.stageTraining,
      x:upperFormDifference(row),baseline:source.probabilities.byStage};
  });
  const rows=evaluate(observations,baseline.clocks);
  const all=compare(rows);
  assert.deepEqual(all.baseline,baseline.metrics.byStage);
  const trained=rows.filter(row => row.stageTraining.length);
  const report={format:'bo5-temporal-form-v1',registration:'2132b72',independent:false,deployable:false,
    inputs:{...inputs,bracket:form.sources.bracket},penalty:formPenalty,lineupBasis:form.lineupBasis,availability:form.availability,
    all,trained:compare(trained),cold:compare(rows.filter(row => !row.stageTraining.length)),
    byStage:Object.fromEntries(['main','qualifier'].map(stage =>
      [stage,{all:compare(rows.filter(row => row.stage===stage)),trained:compare(trained.filter(row => row.stage===stage))}])),rows};
  const bytes=JSON.stringify(report,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
