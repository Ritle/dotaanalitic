import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { eloLink } from '../../packages/prediction/dist/v1-candidate.js';
import { compare } from './bo3-gap-comparison.mjs';
import { sha } from './bo3-gap-source.mjs';
import { identityLookup } from './bo3-history-queue.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { earlierMaps, allowedMaps } from './bo3-uniform-history.mjs';

const base='docs/evidence/s3-09-';
const output=base+'bo3-queue-quality.json';
const coverageHash='1d20a9385fca2ad7ba553795054274cbf143c210b54aaf377abcf4e802ad81f4';
const previousHash='cff243d1d79dcca7917716d9cd7e91217c2131484cf92f8809801e002d55ebda';

// Derive the winner from the registered teams and completed maps in playing order.
export function verifiedWinner(row,label) {
  assert.equal(label.status,'verified');assert.equal(label.seriesId,row.seriesId);
  assert.notEqual(row.teamAId,row.teamBId);
  const games=label.maps.toSorted((a,b)=>a.startedAt.localeCompare(b.startedAt));
  assert([2,3].includes(games.length));
  assert.equal(new Set(games.map(g=>g.mapId)).size,games.length);
  assert.deepEqual(games.map(g=>g.mapId).sort(),row.mapIds.toSorted());
  assert.equal(games[0].mapId,row.scenario.targetMatchId);
  assert.equal(BigInt(Date.parse(games[0].startedAt))*1000n,BigInt(row.scenario.cutoffAtUs));
  const score=[0,0];
  for(const [i,game] of games.entries()) {
    assert(Math.max(...score)<2);
    assert(Date.parse(game.startedAt)<Date.parse(game.completedAt));
    if(i) assert(Date.parse(games[i-1].completedAt)<=Date.parse(game.startedAt));
    assert([row.teamAId,row.teamBId].includes(game.winner));
    score[Number(game.winner===row.teamBId)]++;
  }
  assert.equal(Math.max(...score),2);assert.deepEqual(score,label.score);
  assert.equal(score[0]===2,label.teamAWon);return label.teamAWon;
}
function uniqueIndex(rows) {
  const index=new Map(rows.map(r=>[r.seriesId,r]));
  assert.equal(index.size,rows.length);return index;
}
async function evaluate() {
  const coverage=await pinned(base+'bo3-queue-coverage.json',coverageHash);
  const previous=await pinned(base+'bo3-gap-comparison.json',previousHash);
  const receipt=await pinned(base+'bo3-queue-import.json',coverage.receiptSha256);
  const snapshot=receipt.phases.full.inventory;
  const {history,inventory}=prepareReleaseHistory(await pinned(snapshot.path,snapshot.sha256));
  assert.equal(history.syntheticOnly,false);
  const registered=[],labels=[],reserved={maps:new Set(),series:new Set(),editions:new Set()};
  for(const [scope,source] of Object.entries(previous.sources)) {
    const reg=await pinned(base+scope+'-bo3-registration.json',source.registration);
    const terminal=await pinned(base+scope+'-bo3-terminal-assessment.json',source.terminal);
    assert.equal(terminal.registrationSha256,source.registration);assert.equal(reg.window.bestOf,3);
    reg.window.editionIds.forEach(id=>reserved.editions.add(id));
    for(const r of reg.rows) {
      reserved.series.add('opendota:'+r.seriesId);r.mapIds.forEach(id=>reserved.maps.add(id));
      registered.push(r);
    }
    labels.push(...terminal.labels);
  }
  const targetIndex=uniqueIndex(registered),measured=uniqueIndex(coverage.rows);
  const old=uniqueIndex(previous.rows),outcomes=uniqueIndex(labels);
  assert.equal(targetIndex.size,coverage.denominator);
  const selected=registered.filter(r=>r.included).map(r=>r.seriesId).sort();
  for(const index of [measured,old,outcomes]) assert.deepEqual([...index.keys()].sort(),selected);
  const maps=allowedMaps(history.maps,inventory.metadata,reserved);
  const ids=identityLookup(history.identities,inventory.source.request.snapshotAt);
  const members=team=>team.map(({accountId})=>{assert(ids.has(accountId));return {accountId,playerId:ids.get(accountId)};});
  const rows=[],excluded=[];
  for(const r of registered) {
    const ref={edition:r.edition,seriesId:r.seriesId},m=measured.get(r.seriesId);
    if(!r.included) {
      assert(!r.scenario && r.reasons.length);
      excluded.push({...ref,status:'no_registered_scenario',reasons:r.reasons});continue;
    }
    const s=r.scenario;
    assert.equal(s.lineup.basis,'actual_lineup_reconstructed');
    assert.equal(s.cutoffAtUs,m.cutoffAtUs);assert.equal(r.edition,m.edition);
    if(m.full.featureStatus!=='ready') {
      assert(['identity_unavailable','insufficient_history'].includes(m.full.status));
      excluded.push({...ref,...m.full});continue;
    }
    const body={...history,maps:earlierMaps(maps,s.cutoffAtUs)};
    delete body.sourceFingerprint;
    const f=createV1FeatureBuilder({...body,sourceFingerprint:sha(canonicalContextJson(body))})(
      {...s,teamA:members(s.teamA),teamB:members(s.teamB)});
    assert.equal(f.status,'ready');assert.equal(f.fingerprint,m.full.fingerprint);
    const after=eloLink(f.features.eloDifference);
    const teamAWon=verifiedWinner(r,outcomes.get(r.seriesId)),prior=old.get(r.seriesId);
    assert.equal(prior.edition,r.edition);assert.equal(prior.cutoffAtUs,s.cutoffAtUs);assert.equal(prior.teamAWon,teamAWon);
    rows.push({...ref,cutoffAtUs:s.cutoffAtUs,teamAId:r.teamAId,teamBId:r.teamBId,minimumMaps:f.coverage.minimumPlayerMaps,
      beforeFeatureSha256:prior.afterFeatureSha256,afterFeatureSha256:f.fingerprint,eloDifference:f.features.eloDifference,
      before:prior.after,after,teamAWon});
  }
  assert.equal(rows.length,coverage.summary.full.featureReady);assert.equal(rows.length+excluded.length,targetIndex.size);
  const editions=Object.fromEntries([...reserved.editions].map(id=>[id,compare(rows.filter(r=>r.edition===id))]));
  return {format:'bo3-uniform-queue-paired-quality-v1',developmentOnly:true,lineupBasis:'actual_lineup_reconstructed',
    prospective:false,activated:false,link:'eloLink(eloDifference)',before:'bo3-gap-comparison.after',
    coverageSha256:coverageHash,previousSha256:previousHash,receiptSha256:coverage.receiptSha256,inventory:snapshot,
    codeSha256:sha(await readFile(new URL(import.meta.url))),denominator:targetIndex.size,paired:compare(rows),
    neutral:compare(rows.map(r=>({...r,before:0.5}))).before,editions,rows,excluded};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode=process.argv[2];assert(['build','verify'].includes(mode));
  const report=await evaluate(),bytes=JSON.stringify(report,null,2)+'\n';
  if(mode==='build') await saveOnce(output,bytes);
  else assert.equal(await readFile(output,'utf8'),bytes);
  console.log(mode,report.rows.length,report.paired.before.correct,report.paired.after.correct,sha(bytes));
}
