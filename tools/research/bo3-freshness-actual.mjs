import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson,prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { historySignature } from './bo3-gap-import.mjs';
import { sha } from './bo3-gap-source.mjs';
import { identityLookup } from './bo3-history-queue.mjs';
import { pinned,saveOnce,queuePath } from './bo3-history-queue-details.mjs';
import { freshnessDetails,freshnessHash,prefix } from './bo3-freshness-details.mjs';
import { importPath } from './bo3-freshness-import.mjs';
import { allowedMaps,earlierMaps } from './bo3-uniform-history.mjs';

export function latestUsed(usedIds,maps,accounts,cutoff) {
  const last=new Map();
  for(const id of usedIds) {
    const m=maps.get(id),end=BigInt(m.completedAtUs);
    assert(BigInt(m.startedAtUs)<cutoff && end<cutoff);
    for(const {accountId} of [...m.teamA,...m.teamB]) if(accounts.has(accountId)) {
      const prior=last.get(accountId);
      if(!prior || end>BigInt(prior.completedAtUs) ||
        (end===BigInt(prior.completedAtUs) && BigInt(id)<BigInt(prior.id))) last.set(accountId,{id,completedAtUs:m.completedAtUs});
    }
  }
  return last;
}
function median(values) {
  if(!values.length) return null;
  const a=values.toSorted((x,y)=>x-y),i=Math.floor(a.length/2);
  return a.length%2?a[i]:(a[i-1]+a[i])/2;
}
export function stats(rows) {
  const players=rows.flatMap(r=>r.players),gained=p=>p.afterAgeDays<p.beforeAgeDays;
  return {series:rows.length,ready:rows.filter(r=>r.featureStatus==='ready').length,playerSeries:players.length,
    pairsImproved:players.filter(gained).length,seriesImproved:rows.filter(r=>r.players.some(gained)).length,
    seriesAllTenImproved:rows.filter(r=>r.players.length===10 && r.players.every(gained)).length,
    older:players.filter(p=>p.afterAgeDays>p.beforeAgeDays).length,
    plannedTimeReached:players.filter(p=>p.after.completedAtUs===p.planned.completedAtUs).length,
    plannedIdReached:players.filter(p=>p.after.id===p.planned.id).length,
    medianBeforeDays:median(players.map(p=>p.beforeAgeDays)),medianAfterDays:median(players.map(p=>p.afterAgeDays))};
}
async function measure() {
  const {plan,details}=await freshnessDetails(),receiptBytes=await readFile(importPath),receipt=JSON.parse(receiptBytes);
  assert.equal(receipt.freshnessHash,freshnessHash);assert.deepEqual(details,receipt.details);
  assert.equal(receipt.codeSha256,sha(await readFile('tools/research/bo3-freshness-import.mjs')));
  assert.equal(receipt.detailCodeSha256,sha(await readFile('tools/research/bo3-freshness-details.mjs')));
  const {history,inventory}=prepareReleaseHistory(await pinned(receipt.inventory.path,receipt.inventory.sha256));
  assert.deepEqual(historySignature({history,inventory}),receipt.history);
  const queue=await pinned(queuePath,plan.queueHash),uniformPath=prefix+'uniform-history.json';
  const uniform=await pinned(uniformPath,queue.sources[uniformPath]);
  const reserved={maps:new Set(),series:new Set(),editions:new Set()},targets=new Map();
  for(const [path,hash] of Object.entries(uniform.sources).filter(([p])=>p.endsWith('-registration.json'))) {
    const registration=await pinned(path,hash);
    registration.window.editionIds.forEach(id=>reserved.editions.add(id));
    for(const r of registration.rows) {
      assert(!reserved.series.has('opendota:'+r.seriesId));
      reserved.series.add('opendota:'+r.seriesId);r.mapIds.forEach(id=>reserved.maps.add(id));
      if(r.included) targets.set(r.seriesId,r);
    }
  }
  const allowed=allowedMaps(history.maps,inventory.metadata,reserved),maps=new Map(allowed.map(m=>[m.matchId,m]));
  const ids=identityLookup(history.identities,inventory.source.request.snapshotAt);
  const rows=[];
  for(const old of plan.rows) {
    const target=targets.get(old.seriesId),s=target.scenario,cutoff=BigInt(s.cutoffAtUs);
    assert.equal(old.cutoffAtUs,s.cutoffAtUs);assert.equal(old.edition,target.edition);
    const body={...history,maps:earlierMaps(allowed,s.cutoffAtUs)};
    delete body.sourceFingerprint;
    const side=team=>team.map(({accountId})=>({accountId,playerId:ids.get(accountId)}));
    const feature=createV1FeatureBuilder({...body,sourceFingerprint:sha(canonicalContextJson(body))})(
      {...s,teamA:side(s.teamA),teamB:side(s.teamB)});
    const accounts=new Set([...s.teamA,...s.teamB].map(p=>p.accountId));
    const last=latestUsed(feature.history.usedMatchIds,maps,accounts,cutoff);
    assert.deepEqual(new Set(old.players.map(p=>p.accountId)),accounts);
    const players=old.players.map(p=>{
      const after=last.get(p.accountId);
      assert(after,'previously covered player lost entire history: '+p.accountId);
      const age=end=>Number(cutoff-BigInt(end))/86400000000;
      assert.equal(age(p.used.completedAtUs),p.usedAgeDays);
      return {accountId:p.accountId,before:p.used,planned:p.newer??p.used,after,
        beforeAgeDays:p.usedAgeDays,afterAgeDays:age(after.completedAtUs)};
    });
    rows.push({seriesId:old.seriesId,edition:old.edition,cutoffAtUs:s.cutoffAtUs,beforeFeatureSha256:old.featureSha256,
      featureSha256:feature.fingerprint,featureStatus:feature.status,reasons:feature.reasons,players});
  }
  return {format:'bo3-actual-freshness-v1',freshnessHash,receiptSha256:sha(receiptBytes),inventory:receipt.inventory,
    codeSha256:sha(await readFile(new URL(import.meta.url))),totals:stats(rows),rows,targetSeriesScored:0,activated:false};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode=process.argv[2];assert(['build','verify'].includes(mode));
  const report=await measure(),bytes=JSON.stringify(report,null,2)+'\n',path=prefix+'freshness-actual.json';
  if(mode==='build') await saveOnce(path,bytes);else assert.equal(await readFile(path,'utf8'),bytes);
  console.log(mode,report.totals,sha(bytes));
}
