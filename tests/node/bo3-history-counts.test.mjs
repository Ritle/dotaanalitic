import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { countFrom, countSql, differences } from '../../tools/research/bo3-history-counts.mjs';

test('difference encoding round-trips numeric reserved IDs including bigint values',()=>{
  const ids=['9007199254740999','42','9','5000'];
  let previous=0n;
  assert.deepEqual(differences(ids).split(' ').map(delta=>String(previous+=BigInt(delta))),['9','42','5000','9007199254740999']);
  assert.throws(()=>differences(['42','42']));
  assert.throws(()=>differences(['3x']));
});

test('the query counts unique maps with strict upper, inclusive lower and all three exclusions',()=>{
  const batch=[{account:'42',lo:11,hi:90}], held={maps:new Set(['88','94']),series:new Set(['7']),editions:['5']};
  const sql=countSql(batch,10,held);
  assert(sql.startsWith('SELECT count(DISTINCT m.match_id)::int AS maps'));
  for (const expected of ['(42::bigint,11,90)','m.start_time>=10','m.start_time+m.duration>=a.lo',
    'm.start_time+m.duration<a.hi','m.leagueid NOT IN (5)','coalesce(m.series_id,0) NOT IN','m.match_id NOT IN',
    "string_to_array('88 6',' ')","string_to_array('7',' ')"]) assert(sql.includes(expected));
  assert.throws(()=>countSql([{...batch[0],hi:11}],10,held));
});

test('only an exact successful aggregate row is accepted, including zero',()=>{
  const input={command:'SELECT',err:null,rowCount:1,rows:[{maps:0}]};
  assert.equal(countFrom(JSON.stringify(input)),0);
  for (const change of [{err:'timeout'},{rows:[]},{rowCount:0},{rows:[{maps:3,score:1}]},
    {rows:[{maps:-1}]},{rows:[{maps:'0'}]},{rows:[{maps:null}]}]) {
    assert.throws(()=>countFrom(JSON.stringify({...input,...change})));
  }
});

test('every frozen batch has a distinct bound query and an intact single count',async()=>{
  const dir=new URL('../../docs/evidence/',import.meta.url);
  const planBytes=await readFile(new URL('s3-09-bo3-history-volume.json',dir));
  const plan=JSON.parse(planBytes);
  const report=JSON.parse(await readFile(new URL('s3-09-bo3-history-counts.json',dir)));
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  assert.equal(report.planSha256,sha(planBytes));
  assert.equal(report.rows.length,plan.batches.length);
  assert.equal(new Set(report.rows.map(row=>row.receipt.querySha256)).size,plan.batches.length);
  let pages=0;
  for(const [i,row] of report.rows.entries()) {
    assert.equal(row.batch,i+1);
    assert.equal(row.receipt.payloadSha256,sha(row.receipt.content));
    assert.equal(row.count,countFrom(row.receipt.content));
    assert(row.count>=plan.batches[i].knownIndexedMaps);
    assert.equal(row.pages,Math.floor(row.count/250)+1);
    pages+=row.pages;
  }
  assert.equal(pages,report.enumerationPages);
  assert.equal(report.globalUniqueMaps,null);
});
