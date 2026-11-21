import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { rememberMembership, outcomeIds, qualifierMembership } from '../../tools/research/bo3-bracket-exposure.mjs';
import { sha } from '../../tools/research/exposure-ledger-core.mjs';

test('only observed outcomes join to native series through the same league and map', () => {
  const index = new Map();
  rememberMembership(index,'1','100','51');
  rememberMembership(index,'2','101','52');
  rememberMembership(index,'1','103','53');
  rememberMembership(index,'1','102','0');
  assert.deepEqual(outcomeIds('1',['100','100','101','102'],index),
    {mapIds:['100','101','102'],seriesKeys:['["opendota","51"]']});
  assert.throws(() => rememberMembership(index,'1','100','54'), /conflicting/);
});

test('only exact map membership can resolve a Valve series', () => {
  const raw = {info:{league_id:3},node_groups:[],series_infos:[{series_id:65,match_ids:['171']}]};
  assert.deepEqual(qualifierMembership(raw,'3','172').matchingValveSeries,[]);
  assert.deepEqual(qualifierMembership(raw,'3','171').matchingValveSeries,['65']);
  raw.series_infos.push({series_id:66,match_ids:['171']});
  assert.throws(()=>qualifierMembership(raw,'3','171'), /duplicate qualifier map/);
});

const read = file => readFile(new URL('../../'+file,import.meta.url));
test('archived qualifier receipt and exclusion lists reproduce the decision of the new plan', async () => {
  const base = 'tools/research/bo3-direct-esl-registration-plan-r';
  const [prior, current] = await Promise.all([2,3].map(async n=>JSON.parse(await read(base+n+'.json'))));
  assert.deepEqual({...current,preparedAt:prior.preparedAt,exposure:prior.exposure},prior);
  const [r5,r6] = await Promise.all([prior,current].map(async plan=>{
    const ref=plan.exposure.inventory, bytes=await read(ref.path);
    assert.equal(sha(bytes),ref.sha256);
    return JSON.parse(bytes);
  }));
  assert(r5.capturedAt < r6.capturedAt && r6.capturedAt <= current.preparedAt);
  const qualifier = gunzipSync(await read('docs/evidence/s3-09-ewc-qualifier-18210.json.gz'));
  assert.equal(sha(qualifier),r6.qualifier.payloadSha256);
  assert.deepEqual(qualifierMembership(JSON.parse(qualifier),'18210','8319903870'),
    {seriesLists:107,listedMaps:210,matchingValveSeries:[]});
  assert(r6.mapIds.includes('8319903870'));
  for (const [field,delta] of [['mapIds',108],['seriesKeys',95]]) {
    const items=new Set(r6[field]);
    assert(r5[field].every(x=>items.has(x)));
    assert.equal(items.size,r5[field].length+delta);
  }
  assert.equal(r6.registrationAllowed,false);
  assert.equal(r6.completeGlobalInventory,false);
});
