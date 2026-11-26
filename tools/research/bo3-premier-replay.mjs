import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {pathToFileURL} from 'node:url';
import {prepareReleaseHistory} from '../../packages/db/dist/index.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {evaluateRollingStudy} from './bo3-rolling-development.mjs';
import {replayRolling} from './bo3-rolling-core.mjs';
import {pinned,premierScope,replayDetail,sha} from './bo3-premier-details.mjs';

export function checkBindings(frozen,additional,newId){
  const verified=frozen.filter(i=>i.status==='verified');
  for(const member of additional){
    const byAccount=frozen.filter(i=>i.externalAccountId===member.accountId);
    const byPlayer=verified.filter(i=>i.playerId===member.playerId);
    if(member.accountId===newId){
      assert(!byAccount.length && !byPlayer.length,'new identity collides with frozen history');
    }else{
      assert(byAccount.some(i=>i.status==='verified' && i.playerId===member.playerId),'missing verified anchor');
      assert(byAccount.every(i=>i.status==='provisional'||(i.status==='verified' && i.playerId===member.playerId)) &&
        byPlayer.every(i=>i.externalAccountId===member.accountId),'conflicting account binding');
    }
  }
}
function metrics(rows,key){
  const {n,correct,ties,accuracy,brier,logLoss}=forecastMetrics(rows.map(r=>({probability:r[key],teamAWon:r.teamAWon})));
  return {n,correct,ties,accuracy,brier,logLoss};
}
export function compareCoverage(rows){
  const paired=rows.filter(r=>Number.isFinite(r.before)&&Number.isFinite(r.after));
  const added=rows.filter(r=>!Number.isFinite(r.before)&&Number.isFinite(r.after));
  const lost=rows.filter(r=>Number.isFinite(r.before)&&!Number.isFinite(r.after));
  return {played:rows.length,pairedBefore:metrics(paired,'before'),pairedAfter:metrics(paired,'after'),
    newlyCovered:metrics(added,'after'),allAfter:metrics([...paired,...added],'after'),lost:lost.map(r=>r.seriesId)};
}
export async function evaluatePremierStudy(inventoryPath, inspectHistory){
  const bytes=await readFile(inventoryPath),inventory=JSON.parse(gunzipSync(bytes));
  const {history}=prepareReleaseHistory(inventory);
  const scope=await premierScope();
  const details=await pinned('docs/evidence/s3-09-bo3-premier-map-details.json','ff24189b9c8c900268109cffc81f61303314a46109b7355669c2647224b2da6b');
  const oldSha='c4db0ad833213b65e3c8c4b5d8e16e78628b54091e2387c7750ba600b2afbf02';
  const old=await pinned('docs/evidence/s3-09-bo3-rolling-development.json',oldSha);
  const frozen=await pinned(...old.inputs.expanded);
  const oldIds=new Set(frozen.source.candidates.map(m=>m.matchId));
  const featureBuilder=createV1FeatureBuilder(history);
  assert.deepEqual(history.maps.map(m=>m.matchId).sort(),scope.map(m=>m.match_id).sort());
  for(const [i,witness] of scope.entries()){
    const observation=replayDetail(witness,details.details[i]);
    const m=history.maps.find(v=>v.matchId===witness.match_id);
    const meta=inventory.metadata.find(v=>v.matchId===m.matchId);
    assert(!oldIds.has(m.matchId) && !Object.hasOwn(old.editions,meta.leagueId) && meta.leagueId===witness.leagueid);
    assert(m.isPro && m.seriesKey==='opendota:'+witness.series_id && m.teamAWon===observation.data.radiant_win);
    assert.equal(m.payloadSha256,observation.source.payloadSha256);
    assert.equal(BigInt(m.completedAtUs),BigInt(witness.start_time+witness.duration)*1000000n);
    assert.deepEqual([...m.teamA,...m.teamB].map(p=>p.accountId),witness.players.map(p=>p.account));
    checkBindings(frozen.source.identities,[...m.teamA,...m.teamB],'194979527');
  }
  const changes=new Map();
  const replay=await evaluateRollingStudy(({row,target,maps,documented,reasons})=>{
    const cutoff=BigInt(target.cutoffAtUs);
    const allowed=new Set(featureBuilder(target.scenario).history.usedMatchIds);
    const prior=history.maps.filter(m=>allowed.has(m.matchId));
    assert.equal(prior.length,10);
    assert(prior.every(m=>BigInt(m.completedAtUs)<cutoff && BigInt(m.fetchedAtUs)>cutoff && BigInt(m.labelVerifiedAtUs)>cutoff));
    const after=replayRolling([...maps,...prior],documented,target,reasons);
    if (inspectHistory && after.difference !== null) {
      const {teamA, teamB, cutoffAtUs, seriesKey, mapIds} = target;
      inspectHistory(row.seriesId, {teamA, teamB, cutoffAtUs, seriesKey, mapIds},
        [...maps, ...prior, ...documented.flatMap(({group}) => group.maps)], after.difference);
    }
    assert(!changes.has(row.seriesId));
    changes.set(row.seriesId,{teamAWon:row.teamAWon,minimumPlayerMaps:after.minimumPlayerMaps,
      before:row.documented.difference===null?null:eloLink(row.documented.difference),
      after:after.difference===null?null:eloLink(after.difference),reasons:after.reasons});
  });
  assert.equal(sha(JSON.stringify(replay,null,2)+'\n'),oldSha);
  const rows=replay.rows.map(r=>({edition:r.edition,seriesId:r.seriesId,nodeId:r.nodeId,
    ...(changes.get(r.seriesId)??{before:null,after:null,reasons:r.reasons})}));
  const pooled=compareCoverage(rows);
  assert.equal(pooled.played,144);
  assert.deepEqual(pooled.lost,[]);
  for(const k of ['correct','n','brier','logLoss'])assert.equal(pooled.pairedBefore[k],old.pooled.pairedScores.documented[k]);
  return {format:'bo3-premier-history-development-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'579245a',baselineSha256:oldSha,additionalInventorySha256:sha(bytes),inventoryFingerprint:inventory.fingerprint,
    additionalMaps:history.maps.map(m=>m.matchId),availability:'conditional_historical_results_at_completion',
    addedMapsDocumentedBeforeAnyTarget:0,pooled,editions:Object.fromEntries(Object.keys(old.editions).map(e=>[e,
      compareCoverage(rows.filter(r=>r.edition===e))])),rows};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [inventory,out,...extra]=process.argv.slice(2);assert(inventory&&out&&!extra.length);
  const report=await evaluatePremierStudy(inventory);await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report.pooled));
}
