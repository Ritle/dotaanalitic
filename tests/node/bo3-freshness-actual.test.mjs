import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { latestUsed,stats } from '../../tools/research/bo3-freshness-actual.mjs';

test('last observation follows actual used IDs and breaks equal completion times by numeric ID',()=>{
  const m=end=>({startedAtUs:'1',completedAtUs:end,teamA:[{accountId:'3'}],teamB:[{accountId:'4'}]});
  const maps=new Map([['90',m('8')],['10',m('8')],['2',m('8')],['1',m('9')]]);
  const last=latestUsed(['90','10','2'],maps,new Set(['4']),10n);
  assert.deepEqual([...last],[['4',{id:'2',completedAtUs:'8'}]]);
  assert.throws(()=>latestUsed(['1'],maps,new Set(['3']),9n));
});
test('an equal-time substitute matches the planned freshness without matching its ID',()=>{
  const player={beforeAgeDays:12,afterAgeDays:9,after:{id:'3',completedAtUs:'3'},planned:{id:'4',completedAtUs:'3'}};
  const t=stats([{featureStatus:'ready',players:[player]}]);
  assert.equal(t.plannedTimeReached,1);assert.equal(t.plannedIdReached,0);
  assert.equal(t.pairsImproved,1);assert.equal(t.seriesImproved,1);assert.equal(t.seriesAllTenImproved,0);
});
test('the immutable import and replay account for every requested map and every selected player',async()=>{
  const load=async slug=>JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-'+slug+'.json',import.meta.url)));
  const plan=await load('queue-freshness'),actual=await load('freshness-actual'),receipt=await load('freshness-import');
  const requested=new Set([...plan.totals.cacheIds,...plan.totals.fetchIds]);
  assert.deepEqual(new Set(receipt.details.map(d=>d.id)),requested);
  assert.deepEqual(new Set([...receipt.accepted,...receipt.declined.map(d=>d.id)]),requested);
  assert.deepEqual(new Set([...receipt.eligibleIds,...receipt.ineligible.map(d=>d.id)]),new Set(receipt.accepted));
  assert.equal(receipt.duplicatesVerified,receipt.accepted.length);
  assert.equal(receipt.stable.predictions,receipt.sourceBeforeAndAfter.predictions);
  assert.deepEqual(stats(actual.rows),actual.totals);
  assert.equal(actual.totals.playerSeries,plan.totals.playerSeries);
  const refs=new Map(plan.rows.map(r=>[r.seriesId,r]));
  assert.deepEqual(actual.rows.map(r=>r.seriesId).sort(),[...refs.keys()].sort());
  for(const r of actual.rows) {
    const old=refs.get(r.seriesId);
    assert.equal(r.cutoffAtUs,old.cutoffAtUs);assert.equal(r.beforeFeatureSha256,old.featureSha256);
    assert.deepEqual(r.players.map(p=>[p.accountId,p.before]),old.players.map(p=>[p.accountId,p.used]));
    for(const p of r.players) {
      assert(BigInt(p.after.completedAtUs)<BigInt(r.cutoffAtUs));
      if(p.afterAgeDays<p.beforeAgeDays) assert(receipt.eligibleIds.includes(p.after.id));
    }
  }
});
