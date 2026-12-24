import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {checkedKeys,difference,inspectRegistry,prepare} from './descriptive-r4-exclusion-preflight.mjs';
import {sha} from './research-inputs.mjs';
import {exposureSnapshot} from './shared-exposure.mjs';

const read=name=>readFile(new URL('../../docs/evidence/descriptive-r4-'+name+'-20261224.json',import.meta.url));
const json=async name=>JSON.parse(await read(name));
const scope={review:await json('meetings'),history:await json('history'),registry:(await json('meeting-inputs')).registry};
const report=await json('exclusion-preflight');
const keys=scope.review.preview;
const empty=()=>({mapIds:[],openDotaSeriesIds:[],pandaScoreMeetingIds:[]});

test('the 34 maps are exactly 14 complete groups with no tentative PandaScore keys or deferred IDs',()=>{
  assert.deepEqual(checkedKeys(scope),keys);
  assert.deepEqual(report.missing,keys);
  assert.deepEqual(report.existing,empty());
  assert.deepEqual(report.r4Hits,{mapIds:34,openDotaSeriesIds:14,pandaScoreMeetingIds:0});
  assert.equal(report.dl30Hits,0);
  assert.equal(report.missing.mapIds.length,34);
  assert.equal(report.missing.openDotaSeriesIds.length,14);
  assert(!report.missing.openDotaSeriesIds.includes('1163711'));
  const held=scope.history.groups.filter(g=>g.status==='hold').flatMap(g=>g.mapIds);
  assert(!held.some(id=>report.missing.mapIds.includes(id)));
  for(const field of Object.keys(keys)) {
    assert.equal(report.before[field]+keys[field].length,report.projected[field]);
    assert.equal(report.r4OnlyBefore[field]-keys[field].length,report.r4OnlyAfter[field]);
  }
});

test('a replaced map, hidden sibling, changed cutoff, risk or inferred alias stops preparation',()=>{
  for(const change of [
    s=>{s.review.decisions[0].mapIds[0]='1111111111';},
    s=>{s.review.decisions[0].mapIds.pop();},
    s=>{s.history.groups.find(g=>g.series===keys.openDotaSeriesIds[0]).siblings.push('1111111111');},
    s=>{s.review.eplWindow.until='2026-11-06T00:00:00Z';},
    s=>{s.review.risks.push({series:'1089370'});},
    s=>{s.review.preview.pandaScoreMeetingIds.push('1791745');},
    s=>{s.review.protocolReadAllowed=true;}
  ]) {
    const changed=structuredClone(scope);
    change(changed);
    assert.throws(()=>checkedKeys(changed));
  }
});

test('historical coverage is not shared coverage, decimal keys never cross namespaces',()=>{
  const existing={...empty(),pandaScoreMeetingIds:[keys.openDotaSeriesIds[0]]};
  const r4={...keys,mapIds:[...keys.mapIds,'9100000000000000001']};
  const result=difference(keys,existing,r4,empty());
  assert.deepEqual(result.missing,keys);
  assert.deepEqual(result.r4OnlyAfter,{mapIds:1,openDotaSeriesIds:0,pandaScoreMeetingIds:0});
  assert.equal(result.projected.pandaScoreMeetingIds,1);
  assert.deepEqual(existing.pandaScoreMeetingIds,[keys.openDotaSeriesIds[0]]);
});

test('unexpected shared membership, incomplete R4 or any DL30 map or series hit fails closed',()=>{
  for(const field of ['mapIds','openDotaSeriesIds']) {
    const partial={...empty(),[field]:[keys[field][0]]};
    assert.throws(()=>difference(keys,partial,keys,empty()),/shared_intersection_changed/);
    assert.throws(()=>difference(keys,empty(),{...keys,[field]:keys[field].slice(1)},empty()),/outside_r4/);
    assert.throws(()=>difference(keys,empty(),keys,partial),/dl30_overlap/);
  }
  assert.throws(()=>difference(keys,empty(),keys,{}),/incomplete_inventory/);
});

test('refuses another database, a writable transaction, a new cohort schema or changed registry',async()=>{
  const ok={db:'dota_registry',read_only:true,hashes_ok:true,claims:false,receipts:false};
  for(const [delta,reason] of [[{db:'other'},/wrong_registry/],[{read_only:false},/wrong_registry/],
    [{claims:true},/evidence_changed/],[{receipts:true},/evidence_changed/],[{hashes_ok:false},/evidence_changed/],
    [{},/revisions_changed/]]) {
    const client={async query(sql){
      assert(!/\b(UPDATE|DELETE|INSERT|CREATE|ALTER)\b/i.test(sql));
      return {rows:[sql.includes('current_database')?{...ok,...delta}:
        {inventory:empty(),revisions:[],observed_at:new Date()}]};
    }};
    await assert.rejects(inspectRegistry(client,scope.registry),reason);
  }
});

test('with identical revision IDs, a missing or substituted R4 body still stops the read',async()=>{
  const revisions=[report.inputs.dl30Revision];
  const registry={snapshots:1,revisionSetSha256:sha(revisions.join('\n'))};
  for(const rows of [[],[{body:Buffer.from(JSON.stringify(keys))}]]) {
    let queries=0;
    const client={async query(sql) {
      queries++;
      if(sql.includes('current_database'))return {rows:[{db:'dota_registry',read_only:true,hashes_ok:true,
        claims:false,receipts:false}]};
      if(sql.includes('statement_timestamp'))return {rows:[{inventory:empty(),revisions,observed_at:new Date()}]};
      assert.match(sql,/SELECT body FROM research_artifacts/);
      return {rows};
    }};
    await assert.rejects(inspectRegistry(client,registry),/r4_changed/);
    assert.equal(queries,3);
  }
});

test('the saved digest identifies exactly the reviewed snapshot and is independent of check time',async()=>{
  assert.equal(report.inputs.meetings,sha(await read('meetings')));
  assert.equal(report.inputs.history,sha(await read('history')));
  assert.equal(report.inputs.meetingInputs,sha(await read('meeting-inputs')));
  assert.equal(report.inputs.baseline,scope.registry.revisionSetSha256);
  const bytes=await exposureSnapshot('series-review',report.inputs,report.missing);
  assert.equal(sha(bytes),report.proposedSnapshotSha256);
  assert.deepEqual(await read('exclusion-snapshot'),Buffer.from(bytes,'utf8'));
  assert.equal(sha(await readFile(new URL('./descriptive-r4-exclusion-preflight.mjs',import.meta.url))),
    report.inputs.adapter);
  const synthetic={inventory:empty(),r4:keys,dl30:empty(),revisions:[]};
  const first=await prepare(scope,{...synthetic,observedAt:'2000-01-01T00:00:00Z'});
  const second=await prepare(scope,{...synthetic,observedAt:'2001-01-01T00:00:00Z'});
  assert.equal(first.proposedSnapshotSha256,report.proposedSnapshotSha256);
  assert.deepEqual(first,second);
  assert.equal(report.registrationPerformed,false);
  assert.equal(report.protocolsRead,false);
  assert(Date.parse(report.observedAt[0])<Date.parse(report.observedAt[1]));
});
