import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {calibrated,fitSlope} from './bo3-elo-calibration.mjs';
import {fitFormWeight,formPenalty} from './bo5-temporal-form.mjs';
import {adjusted} from './bo5-temporal-bracket.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {comparePicks} from './bo5-recent-form.mjs';

const inputs={
  form:['.tools/s309-bo3-filtered-form-r1.json','388b1f780bc9a4894d116012beb84b969aadf54491fad24038ef7c878312a241'],
  elo:['.tools/s3-09-series-form-calibration.json','aa5a1502c647576665db1c66cb210f73d9f5615385c84b42cd105fcc2a9c504e'],
  calendar:['docs/evidence/s3-09-calibration-replication-valve.json.gz','b4dbfcfcc82b4b66b12b45afde44e0da6ffed08eb30bf0c1588fcb7eb52341aa'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a']
};
const side=p=>p===0.5?'tie':p>0.5?'A':'B';

function summary(rows) {
  function score(method) {
    const {reliability,...metrics}=forecastMetrics(rows.map(r=>({probability:r[method],teamAWon:r.teamAWon})));
    return metrics;
  }
  const control=score('control'),withForm=score('withForm');
  const picks=rows.map(r=>({id:r.id,control:side(r.control),withForm:side(r.withForm),winner:r.teamAWon?'A':'B'}));
  return {raw:score('probability'),control,withForm,switches:comparePicks(picks,'control','withForm'),
    bothImproved:withForm.brier<control.brier && withForm.logLoss<control.logLoss};
}

export function evaluate(rows,clocks) {
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  for (const r of rows) {
    const clock=clocks[r.edition];
    assert(BigInt(clock.start)<=BigInt(r.cutoff) && BigInt(r.cutoff)<BigInt(r.completed) &&
      BigInt(r.completed)<=BigInt(clock.end),'series outside edition');
    assert(r.probability>0 && r.probability<1 && Number.isFinite(r.x) && Math.abs(r.x)<=2);
    assert.equal(typeof r.teamAWon,'boolean');
  }
  const predictions=[],folds=[];
  const groups=[...Map.groupBy(rows,r=>r.edition)].sort(([a],[b])=>Number(BigInt(clocks[a].start)-BigInt(clocks[b].start)));
  for (const [edition,test] of groups) {
    const training=rows.filter(r=>r.edition!==edition && BigInt(clocks[r.edition].end)<BigInt(clocks[edition].start));
    const slope=training.length?fitSlope(training):1;
    const beta=training.length?fitFormWeight(training.map(r=>({
      x:r.x,baseline:calibrated(r.probability,slope),won:r.teamAWon
    }))):0;
    const tested=test.map(r=>{
      const control=calibrated(r.probability,slope);
      return {...r,control,withForm:adjusted(control,beta*r.x),hasTraining:training.length>0};
    });
    predictions.push(...tested);
    folds.push({edition,trainingIds:training.map(r=>r.id),trainingEditions:[...new Set(training.map(r=>r.edition))],
      testIds:test.map(r=>r.id),slope,beta,metrics:summary(tested)});
  }
  const later=predictions.filter(r=>r.hasTraining);
  const trainedFolds=folds.filter(f=>f.trainingIds.length);
  return {folds,rows:predictions,withTraining:later.length?summary(later):null,
    improvedOnBothLaterEditions:trainedFolds.length===2 && trainedFolds.every(f=>f.metrics.bothImproved)};
}

export async function study() {
  const [form,elo,corpus,bytes]=await Promise.all([pinned(...inputs.form),pinned(...inputs.elo),
    pinned(...inputs.corpus),readFile(inputs.calendar[0])]);
  assert.equal(sha(bytes),inputs.calendar[1]);
  const calendars=JSON.parse(gunzipSync(bytes));
  const groups=new Map(corpus.plans.flatMap(plan=>plan.groups.map(g=>[g.providerSeriesId,g])));
  const audits=new Map(corpus.audit.rows.map(r=>[r.providerSeriesId,r]));
  const clocks={};
  for (const edition of Object.keys(form.editions)) {
    const {info,series_infos:series}=JSON.parse(calendars[edition].body);
    assert.equal(String(info.league_id),edition);
    const ordered=series.toSorted((a,b)=>b.start_time-a.start_time);
    assert(info.start_timestamp<=ordered.at(-1).start_time,'calendar starts after first series');
    const final=ordered[0],id=String(final.series_id),group=groups.get(id);
    assert(final.start_time>ordered[1].start_time && final.series_type===2 && audits.get(id).terminalObserved);
    assert.deepEqual(group.mapIds.toSorted(),final.match_ids.map(String).sort());
    const terminal=group.maps.find(m=>m.id===String(final.match_ids.at(-1)));
    assert(terminal?.isPro && terminal.externalLeague===edition && terminal.outcome.status==='verified');
    const end=evidenceMicros(terminal.outcome.completedAt);
    assert(group.maps.every(m=>m.outcome.status==='verified' && evidenceMicros(m.outcome.completedAt)<=end));
    clocks[edition]={start:String(BigInt(info.start_timestamp)*1000000n),end:String(end),finalMap:terminal.id};
  }
  const baselines=new Map(elo.rows.bo3.map(r=>[r.id,r]));
  assert.equal(baselines.size,elo.rows.bo3.length);
  const observations=form.rows.map(r=>{
    const base=baselines.get(r.id),group=groups.get(r.id),audit=audits.get(r.id);
    assert(base.edition===r.edition && base.winner===r.winner && base.eloFavorite===r.elo && side(base.probabilityA)===r.elo);
    assert(audit.terminalObserved && audit.independence==='exposed' && group.bestOf===3);
    const teamA=[group.teamAId,group.teamBId].sort((a,b)=>Number(a)-Number(b))[0];
    assert.equal(r.winner==='A',teamA===audit.observedWinnerTeamId);
    const maps=group.maps.toSorted((a,b)=>a.startedAt.localeCompare(b.startedAt));
    assert(maps.every(m=>m.isPro && m.externalLeague===r.edition && m.outcome.status==='verified'));
    assert.equal(evidenceMicros(maps[0].startedAt),BigInt(r.cutoff));
    const [a,b]=r.teams.map(team=>team.score);
    assert([a,b].every(s=>Number.isFinite(s)&&Math.abs(s)<=1));
    return {id:r.id,edition:r.edition,cutoff:r.cutoff,completed:String(evidenceMicros(maps.at(-1).outcome.completedAt)),
      probability:base.probabilityA,x:a-b,teamAWon:r.winner==='A'};
  });
  const result=evaluate(observations,clocks);
  assert.deepEqual(result.folds.map(f=>[f.edition,f.trainingIds.length,f.testIds.length]),
    [['19696',0,59],['19785',59,14],['19719',73,40]]);
  return {format:'bo3-temporal-form-v1',registration:'649e5a5',purpose:'development_only',independent:false,deployable:false,
    inputs,historyPolicy:form.historyPolicy,formPenalty,clocks,...result};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const result=await study(),body=JSON.stringify(result,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(result.withTraining));
}
