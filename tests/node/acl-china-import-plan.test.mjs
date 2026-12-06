import assert from 'node:assert/strict';
import test from 'node:test';
import {planSeries} from '../../tools/research/acl-china/series-plan.mjs';

const pkg={league:'19575',manifestSha256:'pkg',proofSha256:'source',pandaIds:['21','22'],
  groups:[{nativeId:'10',bestOf:3,teams:['30','40'],maps:[{id:'11',hashes:['known-1']},{id:'12',hashes:['known-2']}]}]};
const fixture=()=>({
  maps:['11','12','21','22'].map(id=>({id,seriesId:id.startsWith('1')?'target-open':'target-panda',provider:id.startsWith('1')?'opendota':'pandascore',
    nativeId:id.startsWith('1')?'10':'1467989',isPro:true,ingestState:'accepted',completed:true,
    radiant:'30',dire:'40',league:'19575',radiantWin:true,duration:'3000',startedEpoch:'1777700000',revision:'7'})),
  bindings:[{id:'target-open',nativeId:'10',league:'19575',bestOf:3,teams:['40','30']}],
  receipts:['11','12'].map((id,i)=>({id:String(i+50),mapId:id,canonicalId:id,payloadId:id,nativeId:'10',linkedSeries:'target-open',seriesType:'1',
    sha256:'known-'+(i+1),status:'accepted',fetchedAt:'2026-12-05T00:00:00.000000Z',afterSnapshot:false,
    radiant:'30',dire:'40',league:'19575',radiantWin:'true',duration:'3000',startedEpoch:'1777700000'})),
  observations:['21','22'].map(matchId=>({matchId,values:['target-panda'],conflict:false,proofIds:['40']})),
  datasetRefs:[{matchId:'11',n:2}],
});

test('target UUIDs and current revisions produce a stable read-only plan fingerprint',()=>{
  const input=fixture(),first=planSeries(pkg,input);
  assert.equal(first.status,'ready');
  assert.equal(first.proposedRevisions,2);
  assert.equal(first.workingWrites,0);
  assert.equal(first.rows[0].localSeriesId,'target-open');
  assert.equal(first.rows[0].nextRevision,'8');
  assert.equal(first.rows[0].frozenDatasetReferences,2);
  assert.equal(planSeries(pkg,input).planSha256,first.planSha256);
  input.maps[0].revision='8';
  const updated=planSeries(pkg,input);
  assert.equal(updated.rows[0].nextRevision,'9');
  assert.notEqual(updated.planSha256,first.planSha256);
});

test('missing base maps and already accepted observations do not produce new revisions',()=>{
  const input=fixture();
  input.maps=input.maps.filter(m=>m.id!=='12');
  assert.equal(planSeries(pkg,input).status,'needs_base_import');
  assert.equal(planSeries(pkg,input).proposedRevisions,0);
  const completed=fixture();
  for(const matchId of ['11','12'])completed.observations.push({matchId,values:['target-open'],proofIds:['80'],conflict:false});
  const plan=planSeries(pkg,completed);
  assert.equal(plan.status,'already_verified');
  assert.equal(plan.alreadyVerified,2);
  assert.equal(plan.proposedRevisions,0);
});

test('wrong alias, unreviewed receipt and context conflict stop the whole plan',()=>{
  const input=fixture();
  input.bindings[0].id='other-target';
  assert(planSeries(pkg,input).rows[0].reasons.includes('LOCAL_SERIES_LINK_CONFLICT'));
  const digest=fixture();
  digest.receipts[0].sha256='different';
  assert(planSeries(pkg,digest).rows[0].reasons.includes('REVIEWED_OUTCOME_RECEIPT_MISSING'));
  const conflict=fixture();
  conflict.observations.push({matchId:'11',values:['other-target'],proofIds:['90'],conflict:true});
  const result=planSeries(pkg,conflict);
  assert.equal(result.status,'blocked');
  assert.equal(result.proposedRevisions,0);
  assert(result.rows[0].reasons.includes('LOCAL_SERIES_EVIDENCE_CONFLICT'));
});

test('contradictory received-only reports and unexpected sibling maps are not hidden by a good receipt',()=>{
  const input=fixture();
  input.receipts.push({...input.receipts[0],id:'91',status:'received',radiantWin:'false',canonicalId:null});
  assert(planSeries(pkg,input).rows[0].reasons.includes('RECEIPT_OUTCOME_CONFLICT'));
  const sibling=fixture();
  sibling.receipts.push({...sibling.receipts[0],id:'92',mapId:'13',payloadId:'13',canonicalId:null});
  const result=planSeries(pkg,sibling);
  assert.equal(result.status,'blocked');
  assert.deepEqual(result.unexpectedSeriesMembers,['13']);
});
