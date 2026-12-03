import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {createV1FeatureBuilder, V1_FEATURE_POLICY} from '../../packages/prediction/dist/v1-features.js';
import {pinned, sha} from './bo3-premier-details.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';
import {reviewAdditionalHistory} from './dl30-round2-history-review.mjs';

const inputs = {
  pairs:['.tools/dl30-round2-first-pairing-review-r1.json','f4f6f9fa26931fffbe86cf3bc1e88517515751fa1efdebba1762bed4d7275bb0'],
  observations:['.tools/dl30-round2-observations-audit-r1.json','32e7c398c56b0847842687efb71369dc3930b8341a72f8a57e8c74f5d8aec9d2'],
  clocks:['.tools/dl30-round2-starts-audit-r1.json','e442dc4f6e3623cea13d67e0dac7ac369d7c441e111d34ee6f280e3a3af7a80c'],
  bindings:['.tools/dl30-round2-bindings-audit-r1.json','b5334e6a4bd9caf4e5abdd643585e25efc1d383c0c7516ae3c7cd7fef04488a9'],
  inventory:['.tools/dl30-history-after-import-20261130.json','aaa98096a558dfbb2e92f6ec6054d53a348459a54da148aafbe9874bf20888cb'],
  exposed:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a'],
  reserved:['.tools/s3-09-bo5-reconciled-replay.json','3b418366f489cce03d9df219a3028616fc8a6a66e7ab2cba175b44a27b98bc8e'],
  dpc:['.tools/bo3-v2-inventory.json','669d2f7b43bdfa24ef62ff6631ca34a964b38b624167a0b3e1f4bb6cbe26c7de'],
  spec:['docs/evidence/s3-09-direct-elo-bo3-spec.json','2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f']
};
const [output,mode,...extra] = process.argv.slice(2);
assert(output && !extra.length && (mode===undefined || mode==='--review-extra-history'),'expected a new report path and optional --review-extra-history');
const [pairs,observations,clocks,bindings,inventory,exposed,reserved,dpc,spec] =
  await Promise.all(Object.values(inputs).map(pin => pinned(...pin)));
const minimum = spec.candidate.minCompletedProMapsPerPlayer;
assert.equal(minimum,V1_FEATURE_POLICY.minCompletedProMapsPerPlayer);
const firstAt = pairs.firstPaired.recordedAt;
const {history} = prepareReleaseHistory(inventory);
assert(!history.syntheticOnly && evidenceMicros(firstAt) > BigInt(history.snapshotAtUs));
const reservedMaps = new Set(reserved.excludedIds);
const reservedSeries = new Set(reserved.excludedSeries);
const usable = new Map();
for (const row of exposed.audit.rows) {
  const seriesKey = 'opendota:'+row.providerSeriesId;
  if (!row.previouslyExposed || row.independence !== 'exposed' || reservedSeries.has(seriesKey) ||
      row.mapIds.some(id => reservedMaps.has(id))) continue;
  for (const id of row.mapIds) usable.set(id,seriesKey);
}
const baseMaps = history.maps.filter(m => usable.get(m.matchId) === m.seriesKey);
const extension = mode ? await reviewAdditionalHistory({history,inventory,baseMaps,exposed,reserved}) : null;
const maps = extension?.maps??baseMaps;
assert(maps.length > 0 && maps.every(m => BigInt(m.completedAtUs) < BigInt(history.snapshotAtUs)));
// Freeze history and identities at their original date. A later selection may
// reference those existing identities, but cannot add a historical observation.
const frozen = {...history,maps,sourceFingerprint:sha(JSON.stringify([inventory.fingerprint,maps.map(m=>m.matchId)]))};
const builders = new Map();
const dpcCounts = new Map();
for (const map of dpc.historyMaps) {
  assert(BigInt(map.end)*1000000n < evidenceMicros(firstAt) && new Set(map.players).size === 10);
  for (const account of map.players) dpcCounts.set(account,1+(dpcCounts.get(account)??0));
}
function assess(meeting,selected,at) {
  const point = evidenceMicros(at);
  const sorted = selected.toSorted((a,b) => Number(BigInt(a.teamId)-BigInt(b.teamId)));
  assert(sorted[0].teamId !== sorted[1].teamId);
  for (const b of sorted) {
    assert(b.usable && b.players.length===5 && evidenceMicros(b.recordedAt)<point);
    const roster = meeting.teams.find(t=>t.id===b.providerTeamId);
    assert.deepEqual(b.players.map(p=>p.id).sort(),roster.players.map(p=>p.id).sort());
    assert(b.players.every(p=>p.identityStatus==='verified'));
  }
  const sides = sorted.map(b=>b.players.map(({playerId,accountId})=>({playerId,accountId})));
  if (!builders.has(at)) builders.set(at,createV1FeatureBuilder({...frozen,snapshotAtUs:String(point)}));
  const feature = builders.get(at)({
    schemaVersion:1,targetMatchId:null,cutoffAtUs:String(point),teamA:sides[0],teamB:sides[1],
    lineup:{basis:'expected',source:'expected_roster_catalogue_bindings',revision:sorted.map(b=>b.id).join('/'),
      selectedAtUs:String(sorted.reduce((max,b)=>evidenceMicros(b.recordedAt)>max?evidenceMicros(b.recordedAt):max,0n))}
  });
  const members = [...feature.teamA,...feature.teamB];
  return {at,bindings:selected.map(b=>b.id),status:feature.status,reasons:feature.reasons,
    minimumMaps:feature.coverage.minimumPlayerMaps,playersMeetingMinimum:feature.coverage.playersMeetingMinimum,
    dpcPlayersMeetingMinimum:members.filter(p=>(dpcCounts.get(p.accountId)??0)>=minimum).length,
    players:selected.flatMap(b=>b.players.map(p=>{
      const m = members.find(x=>x.accountId===p.accountId);
      const name = meeting.teams.find(t=>t.id===b.providerTeamId).players.find(x=>x.id===p.id).name;
      return {team:b.providerTeamId,name,accountId:p.accountId,maps:m.maps,identityIssue:m.reason};
    }))};
}

assert.equal(pairs.meetings.length,12);
assert.equal(new Set(pairs.meetings.map(m=>m.id)).size,12);
assert.equal(clocks.rows.length,12);
assert.equal(new Set(clocks.rows.map(r=>r.id)).size,12);
const rows = pairs.meetings.map(m=>{
  const clock = clocks.rows.find(c=>c.id===m.id);
  assert.deepEqual(clock.teams.toSorted(),m.teams.map(t=>t.id).sort());
  const end = clock.firstMapAt??clocks.fetchedAt;
  assert(evidenceMicros(firstAt)<evidenceMicros(end) && evidenceMicros(end)<=evidenceMicros(clocks.fetchedAt));
  const pages = observations.rows.filter(r=>r.providerMatchId===m.id && r.providerTournamentId===pairs.stage &&
    r.opponents.length===2 && evidenceMicros(r.observedAt)<evidenceMicros(end));
  assert.equal(pages[0].scheduleSha256,pairs.firstPaired.sha256);
  const initial = m.teams.map(t=>{
    const b = bindings.find(x=>x.id===t.bindingId && x.providerTeamId===t.id);
    assert.deepEqual(b.players.map(p=>[p.id,p.accountId]).sort(),t.players.map(p=>[p.id,p.accountId]).sort());
    return b;
  });
  for(const page of pages) assert.deepEqual(page.opponents.map(s=>s.bindingId).sort(),initial.map(b=>b.id).sort());
  const latest = initial.map(b=>bindings.filter(x=>x.providerTeamId===b.providerTeamId &&
    evidenceMicros(x.recordedAt)<evidenceMicros(end)).at(-1));
  return {meeting:m.id,teams:m.teams.map(t=>t.name),scheduledAt:m.scheduledAt,
    firstMapAt:clock.firstMapAt,providerGameId:clock.gameId,lastPairedPageAt:pages.at(-1).observedAt,
    first:assess(m,initial,firstAt),revised:latest.some((b,i)=>b.id!==initial[i].id)?assess(m,latest,end):null};
});
const report = {format:extension?'dl30-round2-input-audit-v2':'dl30-round2-input-audit-v1',candidate:spec.candidateId,purpose:'input_availability_only',
  clocksFetchedAt:clocks.fetchedAt,inputs,historyFrozenAt:inventory.source.request.snapshotAt,
  historyMaps:maps.length,minimumMaps:minimum,dpcHistoryMaps:dpc.historyMaps.length,...(extension?{historyReview:extension.review}:{}),rows};
const body = JSON.stringify(report,null,2)+'\n';
await writeFile(output,body,{flag:'wx'});
console.log(sha(body),maps.length,'history maps');
