import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {evaluateRollingStudy} from './bo3-rolling-development.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';

const input='docs/evidence/s3-09-bo3-rolling-development.json';
const inputSha256='c4db0ad833213b65e3c8c4b5d8e16e78628b54091e2387c7750ba600b2afbf02';
const hash=b=>createHash('sha256').update(b).digest('hex');
const modes=['baseline','perMap','perSeries','documented'];
function scores(rows,keys){
  return Object.fromEntries(keys.map(k=>{
    const observations=rows.map(r=>({probability:eloLink(r[k].difference),teamAWon:r.teamAWon}));
    const {n,correct,ties,brier,logLoss}=forecastMetrics(observations);
    return [k,{n,correct,ties,brier,logLoss}];
  }));
}
export function summarizeSingleSeries(rows){
  const ready=(r,k)=>Number.isFinite(r[k]?.difference);
  const common=rows.filter(r=>modes.every(k=>ready(r,k)));
  const bothUpdates=rows.filter(r=>ready(r,'perMap')&&ready(r,'perSeries'));
  const extended=bothUpdates.filter(r=>!ready(r,'baseline'));
  const withReplacements=common.filter(r=>r.perSeries.replacementSeries.length>0);
  return {played:rows.length,coverage:Object.fromEntries(modes.map(k=>[k,rows.filter(r=>ready(r,k)).length])),
    paired:scores(common,modes),bothUpdates:scores(bothUpdates,['perMap','perSeries']),
    newCoverage:scores(extended,['perMap','perSeries']),
    afterReplacement:scores(withReplacements,modes),
    distinctPriorSeries:new Set(rows.flatMap(r=>r.perSeries?.addedSeries??[])).size,
    distinctPriorSeriesWithReplacements:new Set(rows.flatMap(r=>r.perSeries?.replacementSeries??[])).size,
    withDocumentedUpdates:rows.filter(r=>r.documented?.addedSeries.length>0).length};
}
export function beatsBoth(summary){
  return summary.paired.perSeries.n>0 && ['brier','logLoss'].every(k=>['baseline','perMap'].every(
    mode=>summary.paired.perSeries[k]<summary.paired[mode][k]));
}
async function run(){
  const previous=await readFile(input);assert.equal(hash(previous),inputSha256);
  const snapshots=new Map();
  const replay=await evaluateRollingStudy(({row,target,maps,conditional,documented,reasons})=>{
    const perSeries=replayRolling(maps,conditional,target,reasons,'per_series');
    const strict=replayRolling(maps,documented,target,reasons,'per_series');
    for(const [candidate,old] of [[perSeries,row.conditional],[strict,row.documented]]){
      assert.deepEqual(candidate.addedSeries,old.addedSeries);assert.equal(candidate.addedMaps,old.addedMaps);
      assert.equal(candidate.minimumPlayerMaps,old.minimumPlayerMaps);assert.deepEqual(candidate.reasons,old.reasons);
    }
    assert(!snapshots.has(target.seriesKey));
    snapshots.set(target.seriesKey,{perSeries,documented:strict});
  });
  assert.equal(hash(JSON.stringify(replay,null,2)+'\n'),inputSha256,'previous whole-study replay');
  const rows=replay.rows.map(r=>{
    const {edition,seriesId,nodeId}=r;
    if(!r.baseline)return {edition,seriesId,nodeId,reasons:r.reasons};
    const extra=snapshots.get('opendota:'+seriesId);assert(extra);
    return {edition,seriesId,nodeId,teamAWon:r.teamAWon,baseline:r.baseline,perMap:r.conditional,...extra};
  });
  const pooled=summarizeSingleSeries(rows),editions=Object.fromEntries(Object.keys(replay.editions)
    .map(id=>[id,summarizeSingleSeries(rows.filter(r=>r.edition===id))]));
  assert.equal(pooled.paired.baseline.n,replay.pooled.paired);
  const betterEditions=Object.keys(editions).filter(id=>beatsBoth(editions[id]));
  return {format:'bo3-single-series-development-v1',purpose:'development_only',independent:false,deployable:false,
    preregistration:'2e7686e',input,inputSha256,policy:{k:32,scale:400,expected:'first_map_lineups_at_first_map_start',
      observed:'verified_series_winner',credit:'maps_played_on_team_divided_by_series_maps',historyCount:'actual_maps_played',
      availability:replay.availability},pooled,editions,betterEditions,
    replicationCriterionMet:beatsBoth(pooled)&&betterEditions.length>=2,rows};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [out]=process.argv.slice(2);assert(out);
  const report=await run();await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({pooled:report.pooled,betterEditions:report.betterEditions,replicate:report.replicationCriterionMet}));
}
