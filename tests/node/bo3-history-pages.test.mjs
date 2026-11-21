import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pageRows, pageSql } from '../../tools/research/bo3-history-pages.mjs';
import { countSql } from '../../tools/research/bo3-history-counts.mjs';

const intervals=[{account:'42',lo:110,hi:120}];
const held={maps:new Set(['400']),series:new Set(['22']),editions:['5']};
const input={cursor:'300',size:250,start:100,intervals,held};
const map={match_id:'301',series_id:null,leagueid:'10',tier:'premium',lobby_type:1,start_time:100,duration:10,slots:[[0,'42']]};
const body=rows=>JSON.stringify({command:'SELECT',err:null,rowCount:rows.length,rows});

test('page cursor and native numeric ordering apply before slot expansion',()=>{
  const count=countSql(intervals,input.start,held);
  const sql=pageSql(count,'9007199254740999',250);
  assert(sql.includes(count.slice(count.indexOf('FROM (VALUES'))));
  assert(sql.includes('m.match_id>9007199254740999\nORDER BY m.match_id LIMIT 250)'));
  assert(sql.indexOf('LIMIT 250')<sql.indexOf('json_agg'));
  assert.throws(()=>pageSql(count,'301x',250));
});

test('retain incomplete lineups and accept an empty terminal page',()=>{
  assert.deepEqual(pageRows(body([map]),input),[map]);
  assert.deepEqual(pageRows(body([]),input),[]);
  const big={...map,match_id:'9007199254740993'};
  assert.deepEqual(pageRows(body([big]),{...input,cursor:'9007199254740992'}),[big]);
});

test('reject duplicate IDs, count mismatch, target membership and invalid interval matches',()=>{
  assert.throws(()=>pageRows(body([map,map]),input));
  assert.throws(()=>pageRows(body([map]).replace('"rowCount":1','"rowCount":0'),input));
  assert.throws(()=>pageRows(body([map]),{...input,cursor:map.match_id}));
  for(const overrides of [{duration:9},{duration:20},{start_time:99,duration:13},{match_id:'400'},
    {series_id:'22'},{leagueid:'5'},{slots:[[0,'71']]},{tier:'amateur'},{winner:true}]) {
    assert.throws(()=>pageRows(body([{...map,...overrides}]),input));
  }
});

test('the evidence partitions the combined ID set and reconciles every planned batch',async()=>{
  const dir=new URL('../../docs/evidence/',import.meta.url);
  const load=async name=>JSON.parse(await readFile(new URL('s3-09-bo3-history-'+name+'.json',dir)));
  const report=await load('pages'),counts=await load('counts'),plan=await load('volume');
  assert.equal(report.batches.length,counts.batches);
  for(const [i,b] of report.batches.entries()) {
    assert.equal(b.batch,counts.rows[i].batch);
    assert.equal(b.expected,counts.rows[i].count);
    assert.equal(b.observed-b.expected,b.delta);
    assert.equal(Math.floor(b.observed/counts.pageSize)+1,b.pages);
  }
  assert.equal(report.pages,report.batches.reduce((sum,b)=>sum+b.pages,0));
  assert.equal(report.totalWithinBatches,report.batches.reduce((sum,b)=>sum+b.observed,0));
  assert.equal(report.listedUnique+report.repeatedAcrossBatches,report.totalWithinBatches);
  const ids=Object.values(report.groups).flat();
  assert.equal(ids.length,report.combinedUnique);
  assert.equal(new Set(ids).size,ids.length);
  assert.equal(report.combinedUnique,report.listedUnique+report.archivedOnly);
  const combined=new Set(ids);
  assert.deepEqual(plan.rows.filter(r=>!combined.has(r.id)).map(r=>r.id),report.previousCandidatesUnconfirmed);
});
