import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { uncovered, pagesFor } from '../../tools/research/bo3-history-volume.mjs';

test('only verified completion seconds close the account window', () => {
  assert.deepEqual(uncovered(10,50,[[5,10],[18,21],[15,20],[21,23],[28,40],[38,48],[50,90]]),
    [[10,15],[23,28],[48,50]]);
  assert.deepEqual(uncovered(10,50,[[0,100]]),[]);
  assert.deepEqual(uncovered(10,50,[]),[[10,50]]);
  assert.deepEqual(uncovered(10,50,[[10,20],[21,50]]),[[20,21]]);
});

test('exactly full final pages need one additional verified response', () => {
  assert.deepEqual([0,249,250,251,500].map(n=>pagesFor(n,250)),[1,1,2,2,3]);
});

test('offline request plan preserves all registered accounts and deduplicates detail requests across batches', async () => {
  const load = async name => JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-'+name+'.json',import.meta.url)));
  const r = await load('bo3-history-volume');
  const regs = await Promise.all(['wallachia','four-edition'].map(s=>load(s+'-bo3-registration')));
  const until = new Map();
  for (const s of regs.flatMap(reg=>reg.rows).filter(row=>row.included).map(row=>row.scenario)) {
    for (const p of [...s.teamA,...s.teamB]) until.set(p.accountId,Math.max(until.get(p.accountId)??0,Number(s.cutoffAtUs)/1e6));
  }
  assert.deepEqual(new Map(r.accounts.map(a=>[a.account,a.until])),until);
  assert.deepEqual(r.accounts.flatMap(a=>a.missing.map(([lo,hi])=>({account:a.account,lo,hi}))),r.batches.flatMap(b=>b.intervals));
  for (const b of r.batches) {
    assert(b.intervals.length>0 && b.intervals.length<=5);
    assert.equal(b.minimumPages,pagesFor(b.knownIndexedMaps,250));
  }
  assert.equal(new Set(r.rows.map(m=>m.id)).size,r.rows.length);
  const absent=r.rows.filter(m=>!m.localRecord && !m.cachedDetail);
  assert.equal(r.summary.missingKnownDetails,absent.length);
  assert.equal(r.summary.confirmedMissingDetails,absent.filter(m=>m.indexed && m.slotsVerified).length);
  assert.equal(r.summary.knownDistinct,r.summary.localRecords+r.summary.cachedOnly+absent.length);
  assert.equal(r.providerRequestsMade,0);
  assert.equal(r.exactRemoteVolume,null);
});
