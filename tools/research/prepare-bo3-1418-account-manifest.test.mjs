import assert from 'node:assert/strict';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {buildAuditedAccountManifest} from './prepare-bo3-1418-account-manifest.mjs';
import {screenGroupParticipation} from './audit-bo3-1418-confirmed-accounts.mjs';
import {sha} from './research-inputs.mjs';

const dbs=['dota_analytics_current','pc2_epl_playin_bo3'];
const r2HistorySha='a'.repeat(64), auditSha='b'.repeat(64);
const historyCutoff='2026-12-09T20:00:00.000Z', r2FrozenAt='2026-12-04T20:00:00.000Z';
const confirmedAt='2026-12-09T01:00:00.000Z';
const asOf='2026-12-10T01:15:00.000Z';
const ids=['401','402'];
function fixture(){
  const identities=Array.from({length:11},(_,i)=>({provider:'opendota',externalAccountId:String(401+i),
    playerId:String(101+i),observationId:String(i+1),status:'verified',knownAt:null,eventAt:null,
    fetchedAt:'2026-12-08T01:00:00.000Z',source:'synthetic',evidenceRef:'synthetic:owner'}));
  const players=identities.map(x=>({accountId:x.externalAccountId,playerId:x.playerId}));
  const map=(n,member)=>({matchId:String(n),startedAtUs:String(20*n),completedAtUs:String(20*n+15),
    teamA:[member,...players.slice(2,6)],teamB:players.slice(6),isPro:true,teamAWon:true});
  const history={format:'epl-bo3-history-candidate-v2',usage:'future-window-preparation',evidenceCutoff:historyCutoff,
    r2:{sha256:r2HistorySha,frozenAt:r2FrozenAt},maps:[map(1,players[0]),map(2,players[1])],identities};
  const historyBytes=gzipSync(JSON.stringify(history));
  const expectedHistorySha=sha(historyBytes);
  const counters=screenGroupParticipation(history.maps.map(m=>({matchId:m.matchId,accountId:m.teamA[0].accountId,
    startedAtUs:m.startedAtUs,completedAtUs:m.completedAtUs})),ids);
  const row={strictlyBeforeSnapshot:true,liveIdentitiesVerified:true,hasSourceReference:true,beforeHistoryCutoff:true,
    primaryAccount:ids[0],additionalAccount:ids[1],decisionId:'88',confirmedAt};
  const audit={format:'bo3-confirmed-account-history-readonly-audit-v1',status:'audit_only_not_registered',
    historySha:expectedHistorySha,historyMaps:2,historyCutoff,r2HistorySha,jointlyValid:true,
    groupManifestCreated:false,forecastsCreated:false,projectionSha256:'c'.repeat(64),
    databaseReads:dbs.map(database=>({database,readOnly:true,observedAt:asOf})),
    results:[{primaryAccount:ids[0],additionalAccount:ids[1],primaryHistoryId:'101',additionalHistoryId:'102',
      status:'compatible_for_future_manifest',reasons:[],sameMapAccounts:true,sameMapClocks:true,beforeR2Freeze:false,
      decisions:dbs.map(database=>({database,row:{...row}})),frozen:structuredClone(counters),
      local:Object.fromEntries(dbs.map(database=>[database,structuredClone(counters)]))}]};
  return {historyBytes,audit,opts:{expectedHistorySha,expectedAuditSha:auditSha,expectedPairs:[ids],expectedMaps:2}};
}
const build=({historyBytes,audit,opts})=>buildAuditedAccountManifest(historyBytes,audit,opts);

test('the draft is reproducible and links an audit, an exact history and no real slots',()=>{
  const f=fixture(),m=build(f);
  assert.deepEqual(build(f),m);
  assert.equal(m.historySha256,f.opts.expectedHistorySha);
  assert.equal(m.auditSha256,auditSha);
  assert.equal(m.evidenceCutoff,asOf);
  assert.equal(m.historyCutoff,historyCutoff);
  assert.equal(m.registeredAt,null);
  assert.equal(m.deployable,false);
  assert.deepEqual(m.slots,[]);
  assert.deepEqual(m.links,[{primaryAccount:'401',additionalAccount:'402',primaryId:'101',additionalId:'102',
    decisionId:'88',confirmedAt}]);
  assert.equal(m.coverage[0].uniqueMaps,2);
});
test('a different snapshot is rejected whether the switched input is bytes or an audit',()=>{
  const f=fixture();
  assert.throws(()=>build({...f,historyBytes:Buffer.from('different history')}),/history digest mismatch/);
  f.audit.historySha='d'.repeat(64);
  assert.throws(()=>build(f),/audit belongs to another history/);
});
test('a stale clock or non-read-only database cannot supply the evidence cutoff',()=>{
  const f=fixture();f.audit.databaseReads[1].observedAt='2026-12-08T01:00:00.000Z';
  assert.throws(()=>build(f),/read-only audit clock mismatch/);
  f.audit.databaseReads[1].observedAt=asOf;f.audit.databaseReads[1].readOnly=false;
  assert.throws(()=>build(f),/read-only audit clock mismatch/);
});
test('a different pair, unknown owner, or late decision is not copied into a draft',()=>{
  const f=fixture();
  f.audit.results[0].decisions[1].row.additionalAccount='419';
  assert.throws(()=>build(f),/owner decision pair mismatch/);
  f.audit.results[0].decisions[1].row.additionalAccount=ids[1];
  f.audit.results[0].decisions[1].row.confirmedAt=historyCutoff;
  assert.throws(()=>build(f),/owner decision outside historical bounds/);
  f.audit.results[0].decisions[1].row.confirmedAt=confirmedAt;
  f.audit.results[0].additionalHistoryId='999';
  assert.throws(()=>build(f),/frozen owner audit mismatch/);
});
test('matching counts alone cannot replace the map and clock digests',()=>{
  const f=fixture();
  f.audit.results[0].local[dbs[1]].mapClocksSha256='d'.repeat(64);
  assert.throws(()=>build(f),/database participation audit mismatch/);
  f.audit.results[0].frozen.mapAccountsSha256='d'.repeat(64);
  assert.throws(()=>build(f),/frozen participation audit mismatch/);
});
