import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { assess, identityLookup, indexCandidates } from '../../tools/research/bo3-history-queue.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(100+i)]);
const ids=new Map(slots.map(([,a])=>[a,a]));
const map=(id,start,end,source)=>({match_id:id,series_id:'9',slots,start_time:start,duration:end-start,source});

test('select cached maps first, break equal-time ties by numeric ID and reject completion at cutoff',()=>{
  const rows=[map('20',2,5,'fetch'),map('3',2,5,'fetch'),map('4',1,9,'cache'),map('5',1,10,'cache')];
  const {byAccount}=indexCandidates(rows,ids);
  const actual=assess(['100','101'],new Map([['100',3],['101',4]]),10000000n,byAccount);
  assert(actual.possible && !actual.cacheReady);
  assert.deepEqual(actual.cache,['4']);
  assert.deepEqual(actual.fetch,['3']);
  assert(assess(['100'],new Map([['100',3]]),10000001n,byAccount).cacheReady);
});

test('an unlinked opponent, repeated canonical player or unknown series blocks credit for everyone on a map',()=>{
  const m=map('10',1,2,'cache');
  const partial=new Map(ids);partial.delete('109');
  const duplicate=new Map(ids);duplicate.set('109','108');
  for(const lookup of [partial,duplicate]) assert.equal(indexCandidates([m],lookup).excluded.unresolvedPlayers,1);
  assert.equal(indexCandidates([{...m,series_id:'0'}],ids).excluded.unknownSeries,1);
  const r=assess(['100','999'],new Map([['100',4],['999',3]]),3000000n,indexCandidates([m],ids).byAccount);
  assert(!r.possible && r.blocked[0].stillNeeded===2);
  assert.deepEqual(r.cache,[]);
});

test('links respect the inventory clock and reject conflicting and cross-account histories',()=>{
  const at='2026-11-20T00:00:00.000Z';
  const row={observationId:'proof:1',source:'fixture',provider:'opendota',externalAccountId:'101',playerId:'9',
    status:'verified',eventAt:null,knownAt:null,fetchedAt:at,evidenceRef:'fixture'};
  assert.equal(identityLookup([row],at).get('101'),'9');
  for(const extra of [{status:'rejected'},{playerId:'10'},{externalAccountId:'102'}]) {
    assert.equal(identityLookup([row,{...row,...extra,observationId:'proof:2'}],at).size,0);
  }
  assert.equal(identityLookup([{...row,fetchedAt:'2026-11-21T00:00:00.000Z'}],at).size,0);
});

test('the evidence partitions all registered scenarios and queue IDs belong to their frozen source groups',async()=>{
  const dir=new URL('../../docs/evidence/',import.meta.url);
  const load=async name=>JSON.parse(await readFile(new URL('s3-09-bo3-'+name+'.json',dir)));
  const report=await load('history-queue'),pages=await load('history-pages'),baseline=await load('uniform-history');
  assert.deepEqual(new Set(report.rows.map(r=>r.seriesId)),new Set(baseline.rows.filter(r=>r.lineupBasis).map(r=>r.seriesId)));
  assert.equal(report.summary.identityBlocked+report.summary.fullCeiling+report.summary.stillShort,report.rows.length);
  assert.equal(report.summary.localReady,baseline.totals.conditionalHistoryReady);
  for(const [group,field,source] of [['cachedIds','cache','cachedOnly'],['downloadIds','fetch','missingCompleteSlots']]) {
    const ids=report.queue[group],expected=new Set(report.rows.flatMap(r=>r[field]??[]));
    assert.equal(ids.length,expected.size);
    assert.deepEqual(new Set(ids),expected);
    const present=new Set(pages.groups[source]);assert(ids.every(id=>present.has(id)));
  }
});
