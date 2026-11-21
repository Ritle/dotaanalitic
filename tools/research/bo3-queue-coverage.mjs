import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder, V1_FEATURE_POLICY } from '../../packages/prediction/dist/v1-features.js';
import { sha } from './bo3-gap-source.mjs';
import { historySignature } from './bo3-gap-import.mjs';
import { identityLookup } from './bo3-history-queue.mjs';
import { allowedMaps, earlierMaps } from './bo3-uniform-history.mjs';
import { pinned, queueDetails, queueHash, saveOnce } from './bo3-history-queue-details.mjs';
import { receiptPath } from './bo3-queue-import.mjs';

const output='docs/evidence/s3-09-bo3-queue-coverage.json';
const minimum=V1_FEATURE_POLICY.minCompletedProMapsPerPlayer;
function measure(prepared,targets,reserved) {
  const {inventory,history}=prepared;
  const ids=identityLookup(history.identities,inventory.source.request.snapshotAt);
  const maps=allowedMaps(history.maps,inventory.metadata,reserved);
  return targets.map(({scenario:s})=>{
    assert.equal(s.lineup.basis,'actual_lineup_reconstructed');
    const accounts=[...s.teamA,...s.teamB].map(p=>p.accountId),missing=accounts.filter(a=>!ids.has(a));
    assert.equal(new Set(accounts).size,10);
    if(missing.length) return {status:'identity_unavailable',missing};
    assert.equal(new Set(accounts.map(a=>ids.get(a))).size,10);
    const side=players=>players.map(({accountId})=>({accountId,playerId:ids.get(accountId)}));
    const body={...history,maps:earlierMaps(maps,s.cutoffAtUs)};
    delete body.sourceFingerprint;
    const f=createV1FeatureBuilder({...body,sourceFingerprint:sha(canonicalContextJson(body))})(
      {...s,teamA:side(s.teamA),teamB:side(s.teamB)});
    const used=new Set(f.history.usedMatchIds),counts=new Map(accounts.map(a=>[a,0]));
    for(const m of body.maps) if(used.has(m.matchId)) for(const p of [...m.teamA,...m.teamB]) {
      if(counts.has(p.accountId)) counts.set(p.accountId,counts.get(p.accountId)+1);
    }
    const players=[...f.teamA,...f.teamB];
    for(const p of players) assert.equal(p.maps,counts.get(p.accountId));
    const short=players.filter(p=>p.maps<minimum).map(({accountId,maps})=>({accountId,maps}));
    const status=players.some(p=>p.reason)?'identity_unavailable':short.length?'insufficient_history':'history_ready';
    return {status,featureStatus:f.status,featureReasons:f.reasons,minimumMaps:f.coverage.minimumPlayerMaps,short,
      usedMaps:used.size,fingerprint:f.fingerprint};
  });
}
async function run(mode) {
  assert(['build','verify'].includes(mode));
  const {q,details}=await queueDetails();
  const receiptBytes=await readFile(receiptPath),receipt=JSON.parse(receiptBytes);
  assert.equal(receipt.queueHash,queueHash);assert.deepEqual(receipt.details,details);
  assert.equal(receipt.codeSha256,sha(await readFile('tools/research/bo3-queue-import.mjs')));
  assert.equal(receipt.detailCodeSha256,sha(await readFile('tools/research/bo3-history-queue-details.mjs')));
  const uniformPath='docs/evidence/s3-09-bo3-uniform-history.json',uniform=await pinned(uniformPath,q.sources[uniformPath]);
  const reserved={maps:new Set(),editions:new Set(),series:new Set()},targets=[];
  for(const [path,hash] of Object.entries(uniform.sources).filter(([p])=>p.endsWith('-registration.json'))) {
    const reg=await pinned(path,hash);
    reg.window.editionIds.forEach(e=>reserved.editions.add(e));
    for(const r of reg.rows) {
      assert(!reserved.series.has('opendota:'+r.seriesId));
      reserved.series.add('opendota:'+r.seriesId);r.mapIds.forEach(id=>reserved.maps.add(id));
      if(r.included) targets.push(r);
    }
  }
  assert.equal(reserved.series.size,q.denominator);assert.equal(targets.length,q.rows.length);
  const before=new Map(uniform.rows.map(r=>[r.seriesId,r]));
  const rows=targets.map(r=>({edition:r.edition,seriesId:r.seriesId,cutoffAtUs:r.scenario.cutoffAtUs,baseline:before.get(r.seriesId).status}));
  const estimates=new Map(q.rows.map(r=>[r.seriesId,r])),summary={};
  for(const [phase,p] of Object.entries(receipt.phases)) {
    const prepared=prepareReleaseHistory(await pinned(p.inventory.path,p.inventory.sha256));
    assert.deepEqual(historySignature(prepared),p.history);
    const measurements=measure(prepared,targets,reserved);
    measurements.forEach((m,i)=>{rows[i][phase]=m;});
    const estimateField=phase==='cache'?'cacheReady':'possible';
    summary[phase]={eligibleImported:p.eligible.length,conditionalHistoryReady:measurements.filter(m=>m.status==='history_ready').length,
      featureReady:measurements.filter(m=>m.featureStatus==='ready').length,identityBlocked:measurements.filter(m=>m.status==='identity_unavailable').length,
      historyShort:measurements.filter(m=>m.status==='insufficient_history').length,
      differencesFromEstimate:rows.filter(r=>Boolean(estimates.get(r.seriesId)[estimateField])!==(r[phase].status==='history_ready')).map(r=>r.seriesId)};
    console.log(phase,JSON.stringify(summary[phase]));
  }
  const report={format:'s309-bo3-first-queue-coverage-v1',receiptSha256:sha(receiptBytes),queueHash,
    codeSha256:sha(await readFile(new URL(import.meta.url))),minimum,denominator:q.denominator,scenarios:targets.length,
    missingScenario:q.denominator-targets.length,baselineReady:uniform.totals.conditionalHistoryReady,
    summary,rows,preStartReady:0,targetOutcomesScored:false,activated:false};
  const bytes=JSON.stringify(report,null,2)+'\n';
  if(mode==='build') await saveOnce(output,bytes);
  else assert.equal(await readFile(output,'utf8'),bytes);
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await run(process.argv[2]);
