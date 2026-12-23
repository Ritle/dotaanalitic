import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {checkH2,exclusions,inspectRegistry} from './exclusion-preflight.mjs';
import {sha} from '../research-inputs.mjs';
import {exposureSnapshot} from '../shared-exposure.mjs';

const report = JSON.parse(await readFile(new URL('../../../docs/evidence/acl-exclusion-preview.json',import.meta.url)));
const baseline = () => ({
  mapIds:[...report.siblings],openDotaSeriesIds:['1091063','1093357','1093773'],pandaScoreMeetingIds:[]
});

test('prepares only the missing 20 map, 11 OpenDota and one PandaScore keys',()=>{
  const inventory = baseline();
  const {existing,missing} = exclusions(report,inventory);
  assert.deepEqual(existing.mapIds,[]);
  assert.deepEqual(existing.openDotaSeriesIds,baseline().openDotaSeriesIds);
  assert.deepEqual(missing.mapIds,report.proposed.mapIds);
  assert.deepEqual(missing.openDotaSeriesIds,[
    '1087283','1087294','1087634','1087701','1088222','1088281',
    '1090027','1090034','1091097','1092981','1093258'
  ]);
  assert.deepEqual(missing.pandaScoreMeetingIds,['1467989']);
  assert.deepEqual(inventory,baseline());
});

test('equal digits in another namespace do not suppress a key',()=>{
  const inventory = baseline();
  inventory.openDotaSeriesIds.push('1467989');
  inventory.pandaScoreMeetingIds.push('1093258');
  assert.deepEqual(exclusions(report,inventory),exclusions(report,baseline()));
});

test('R4 protects the 24 maps but does not publish them into the shared feed',()=>{
  const dl30 = {mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]};
  const r4 = {mapIds:[...report.proposed.mapIds,...report.siblings],
    openDotaSeriesIds:report.proposed.openDotaSeriesIds,pandaScoreMeetingIds:[]};
  assert.deepEqual(checkH2(report,r4,dl30),{r4MapHits:24,r4OpenDotaHits:14,r4PandaScoreHits:0,dl30Hits:0});
  assert.throws(()=>checkH2(report,{...r4,mapIds:report.proposed.mapIds},dl30),/h2_overlap_changed/);
  assert.throws(()=>checkH2(report,{...r4,pandaScoreMeetingIds:['1467989']},dl30),/h2_overlap_changed/);
  assert.throws(()=>checkH2(report,r4,{...dl30,openDotaSeriesIds:['1093258']}),/dl30_overlap/);
});

test('a new match in any namespace, missing sibling or incomplete inventory stops preparation',()=>{
  for (const [field,id] of [['mapIds','8794593044'],['openDotaSeriesIds','1093258'],['pandaScoreMeetingIds','1467989']]) {
    const inventory = baseline();
    inventory[field].push(id);
    assert.throws(()=>exclusions(report,inventory),/acl_intersection_changed/);
  }
  assert.throws(()=>exclusions(report,{...baseline(),mapIds:[]}),/acl_sibling_missing/);
  assert.throws(()=>exclusions(report,{}),/incomplete_inventory/);
});

function client(overrides) {
  const status = {database_name:'dota_registry',read_only:true,hashes_ok:true,pc2_verified:true,
    claims_table:false,receipts_table:false,...overrides};
  return {async query(sql) {
    assert.match(sql,/^\s*(SELECT|WITH)\b/);
    if (sql.includes('current_database()')) return {rows:[status]};
    return {rows:[{observed_at:new Date(0),revisions:['0'.repeat(64)],inventory:{}}]};
  }};
}

test('refuses a different registry, writable transaction or unverifiable source',async()=>{
  for (const change of [{database_name:'other'},{read_only:false},{hashes_ok:false},{pc2_verified:false}]) {
    await assert.rejects(inspectRegistry(client(change)),/wrong_registry_or_mode|registry_evidence_changed/);
  }
});

test('new claims schema or a changed revision list requires reassessment',async()=>{
  for (const field of ['claims_table','receipts_table']) {
    await assert.rejects(inspectRegistry(client({[field]:true})),/cohort_schema_changed/);
  }
  await assert.rejects(inspectRegistry(client({})),/registry_revisions_changed/);
});

test('the saved proposal reproduces the exact snapshot without database access',async()=>{
  const saved = JSON.parse(await readFile(new URL('../../../docs/evidence/acl-exclusion-preflight.json',import.meta.url)));
  assert.equal(saved.inputs.adapter,sha(await readFile(new URL('./exclusion-preflight.mjs',import.meta.url))));
  assert.equal(saved.inputs.preview,sha(await readFile(new URL('../../../docs/evidence/acl-exclusion-preview.json',import.meta.url))));
  assert.deepEqual(exclusions(report,baseline()),{missing:saved.missing,existing:saved.existing});
  const snapshot = await exposureSnapshot('series-review',saved.inputs,saved.missing);
  assert.equal(sha(snapshot),saved.proposedSnapshotSha256);
  assert.equal(saved.registrationPerformed,false);
  assert.equal(saved.protocolsRead,false);
});
