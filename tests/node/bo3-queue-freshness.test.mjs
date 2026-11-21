import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { newerMap, summarize } from '../../tools/research/bo3-queue-freshness.mjs';

test('only a strictly newer completion strictly before the individual cutoff gains freshness',()=>{
  const map=(start,end)=>({id:'12',source:'fetch',start,end});
  assert.equal(newerMap([map(1,10),map(11,20)],10000000n,20000000n),null);
  assert.equal(newerMap([map(1,10),map(11,20)],10000000n,20000001n).end,20);
});
test('recency wins over cache availability; equal completions prefer cache then smaller numeric ID',()=>{
  const map=(id,source,end)=>({id,source,start:1,end});
  const tied=[map('100','cache',3),map('20','cache',3),map('2','fetch',3)];
  assert.equal(newerMap(tied,0n,9000000n).id,'20');
  assert.equal(newerMap([...tied,map('10','fetch',4)],0n,9000000n).id,'10');
  assert.equal(newerMap(tied.toReversed(),3000000n,9000000n),null);
});
test('stored queue deduplicates maps across players and series and preserves all frozen eligible scenarios',async()=>{
  const load=async name=>JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-queue-'+name+'.json',import.meta.url)));
  const report=await load('freshness'),coverage=await load('coverage');
  assert.deepEqual(report.totals,summarize(report.rows));
  const refs=new Map(coverage.rows.filter(r=>r.full.featureStatus==='ready').map(r=>[r.seriesId,r]));
  assert.deepEqual(report.rows.map(r=>r.seriesId).sort(),[...refs.keys()].sort());
  const groups={cache:new Set(),fetch:new Set()};
  for(const r of report.rows) {
    assert.equal(refs.get(r.seriesId).full.fingerprint,r.featureSha256);
    assert.equal(r.players.length,10);
    assert.equal(new Set(r.players.map(p=>p.accountId)).size,10);
    for(const p of r.players) {
      assert(BigInt(p.used.completedAtUs)<BigInt(r.cutoffAtUs));
      if(!p.newer){assert.equal(p.possibleAgeDays,p.usedAgeDays);continue;}
      assert(BigInt(p.newer.completedAtUs)>BigInt(p.used.completedAtUs) && BigInt(p.newer.completedAtUs)<BigInt(r.cutoffAtUs));
      groups[p.newer.source].add(p.newer.id);
    }
  }
  assert.deepEqual(groups.cache,new Set(report.totals.cacheIds));
  assert.deepEqual(groups.fetch,new Set(report.totals.fetchIds));
  assert(!report.totals.cacheIds.some(id=>groups.fetch.has(id)));
});
