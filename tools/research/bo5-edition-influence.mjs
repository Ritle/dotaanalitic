import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {switches} from './bo5-bracket-adjustment.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

const parent=['.tools/s3-09-bo5-temporal-bracket.json','20fb9d62eb47507d36a473ca189587437ac2fc15bf1dcf61d4d318284c5e7235'];
const methods=['byStage','elo','neutral'];
const controls=['elo','neutral'];

function score(rows) {
  const metrics={};
  for(const method of methods) {
    const {reliability,...result}=forecastMetrics(rows.map(row=>({
      probability:row.probabilities[method],teamAWon:row.upperWon})));
    metrics[method]=result;
  }
  return metrics;
}

function differences(metrics,weight=1) {
  return Object.fromEntries(controls.map(control=>[control,{
    brier:(metrics.byStage.brier-metrics[control].brier)*weight,
    logLoss:(metrics.byStage.logLoss-metrics[control].logLoss)*weight
  }]));
}

export function editionInfluence(rows) {
  assert.equal(new Set(rows.map(r=>r.series)).size,rows.length,'duplicate series');
  assert(rows.every(r=>r.series && r.group && r.edition && ['main','qualifier'].includes(r.stage) &&
    r.probabilities.neutral===0.5),'invalid frozen observation');
  const groups=Map.groupBy(rows,r=>r.group);
  assert(groups.size>=2,'need at least two editions');
  const metrics=score(rows);
  const editions=[];
  for(const [group,members] of groups) {
    const rest=rows.filter(r=>r.group!==group);
    const omitted=score(members), retained=score(rest);
    editions.push({group,edition:(members.find(r=>r.stage==='main')??members[0]).edition,
      omittedSeries:members.map(r=>r.series),remainingSeries:rest.map(r=>r.series),
      omitted,contribution:differences(omitted,members.length/rows.length),
      retained,difference:differences(retained),switches:switches(members,'byStage')});
  }
  return {metrics,difference:differences(metrics),editions};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && extra.length===0,'expected a new report path');
  const original=await pinned(...parent);
  assert(original.format==='bo5-temporal-bracket-v1' && original.independent===false && original.deployable===false);
  const result=editionInfluence(original.rows);
  assert(result.metrics.byStage.n===18 && result.editions.length===13);
  for(const method of methods) assert.deepEqual(result.metrics[method],original.metrics[method]);
  const bytes=JSON.stringify({format:'bo5-edition-influence-v1',registration:'2d15a18',
    independent:false,deployable:false,protocol:'omit_edition_from_scoring_frozen_predictions',
    inputs:{parent},...result},null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
