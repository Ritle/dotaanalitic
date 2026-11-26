import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';

const inputs = {
  's3-09-series-development-evaluation.json':'59794592350a3ab77d40bbc67e6560ba537d61306226b9ec2df84b0a58816018',
  's3-09-wallachia-development-evaluation.json':'f969f078428020925abb6e11f28cdbff61085c448b92f7cff5cbc1a4d0550679',
  's3-09-calibration-replication.json':'fa6fd6fd8d85113a26c8088f6018229bd5c5d80c7d5af91eaa6fd010a6da8510'
};
function paired(elo, bo3) {
  assert(elo.n>0 && elo.n===bo3.n && elo.correct===bo3.correct && elo.ties===bo3.ties);
  const scores = m => ({brier:m.brier,logLoss:m.logLoss});
  return {n:elo.n,correct:elo.correct,ties:elo.ties,elo:scores(elo),bo3:scores(bo3),
    bo3MinusElo:{brier:bo3.brier-elo.brier,logLoss:bo3.logLoss-elo.logLoss}};
}

// Both losses are arithmetic means of individual series losses.
export function poolEditions(editions) {
  assert(editions.length>0);
  const n = editions.reduce((sum,e)=>sum+e.n,0);
  const correct = editions.reduce((sum,e)=>sum+e.correct,0);
  const ties = editions.reduce((sum,e)=>sum+e.ties,0);
  const weighted = (model,metric) => editions.reduce((sum,e)=>sum+e[model][metric]*e.n,0)/n;
  const model = key => ({n,correct,ties,brier:weighted(key,'brier'),logLoss:weighted(key,'logLoss')});
  return paired(model('elo'),model('bo3'));
}

export async function compareEditions() {
  const [dl,wallachia,replication] = await Promise.all(Object.entries(inputs).map(async ([name,sha])=>{
    const bytes = await readFile(new URL('../../docs/evidence/'+name,import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),sha,name);
    return JSON.parse(bytes);
  }));
  for (const report of [dl.result,wallachia,replication]) {
    assert(report.purpose==='development_only' && report.independent===false && report.deployable===false);
  }
  const archived = (edition,models) => ({edition,...paired(models.map,models.series)});
  const names = {'17891':'PGL Wallachia 3','18058':'PGL Wallachia 4','18358':'PGL Wallachia 5'};
  const editions = [archived('DreamLeague 25',dl.result.byFormat[3].models),
    ...wallachia.editions.map(e=>archived(names[e.edition],e.models))];
  for (const [id,edition] of Object.entries(replication.editionNames)) {
    const rows = replication.series.filter(s=>s.edition===id && Number.isFinite(s.difference));
    assert.equal(rows.length,replication.editions[id].scored);
    assert(rows.every(r=>r.reasons.length===0 && typeof r.teamAWon==='boolean'));
    const elo = rows.map(r=>({probability:eloLink(r.difference),teamAWon:r.teamAWon}));
    const bo3 = elo.map(r=>({...r,probability:seriesCandidateProbability(r.probability,3)}));
    editions.push({edition,...paired(forecastMetrics(elo),forecastMetrics(bo3))});
  }
  assert(editions.length===7 && new Set(editions.map(e=>e.edition)).size===7 && editions.every(e=>e.edition));
  const pooled = poolEditions(editions);
  assert(pooled.n===269 && pooled.correct===167 && pooled.ties===0);
  const leaveOneOut = editions.map(omitted=>({omitted:omitted.edition,...poolEditions(editions.filter(e=>e!==omitted))}));
  return {format:'bo3-seven-edition-comparison-v1',purpose:'development_only',independent:false,deployable:false,
    inputs,editions,pooled,leaveOneOut};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [file,...extra]=process.argv.slice(2);
  assert.equal(extra.length,0);
  const output=JSON.stringify(await compareEditions(),null,2)+'\n';
  if(file) await writeFile(file,output,{flag:'wx'});
  else process.stdout.write(output);
}
