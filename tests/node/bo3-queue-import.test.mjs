import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { detailReasons, queueHash } from '../../tools/research/bo3-history-queue-details.mjs';
import { sha } from '../../tools/research/bo3-gap-source.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132].map((s,i)=>[s,String(100+i)]);
const meta={match_id:'321',leagueid:'20',series_id:'42',start_time:1700000000,duration:100,tier:'professional',slots};
const match={...meta,lobby_type:1,radiant_win:false,players:slots.map(([player_slot,account_id])=>({player_slot,account_id})).reverse()};
const at=new Date((meta.start_time+meta.duration)*1000).toISOString();
test('full detail accepts unordered slots and a Dire win at observed completion',()=>{
  assert.deepEqual(detailReasons(match,meta,at),[]);
});
test('detail rejects unfinished, mismatched or ambiguous history',()=>{
  for(const delta of [{match_id:'2'},{series_id:'8'},{leagueid:'9'},{lobby_type:0}])
    assert(detailReasons({...match,...delta},meta,at).includes('MAP_CONTEXT_MISMATCH'));
  for(const delta of [{start_time:1},{duration:101},{radiant_win:null}])
    assert(detailReasons({...match,...delta},meta,at).includes('COMPLETION_MISMATCH'));
  assert(detailReasons(match,meta,new Date(Date.parse(at)-1).toISOString()).includes('COMPLETION_MISMATCH'));
  const players=match.players.map((p,i)=>i===0?{...p,account_id:match.players[1].account_id}:p);
  assert(detailReasons({...match,players},meta,at).includes('SLOTS_MISMATCH'));
});
test('queue receipt and measured cohorts reconcile per series and per import stage',async()=>{
  const file=name=>readFile(new URL('../../docs/evidence/s3-09-bo3-'+name+'.json',import.meta.url));
  const raw=await file('queue-import'),receipt=JSON.parse(raw),report=JSON.parse(await file('queue-coverage'));
  const q=JSON.parse(await file('history-queue'));
  assert.equal(report.receiptSha256,sha(raw));assert.equal(receipt.queueHash,queueHash);
  const expected=new Set(q.rows.map(r=>r.seriesId));
  assert.equal(report.rows.length,expected.size);assert.deepEqual(new Set(report.rows.map(r=>r.seriesId)),expected);
  assert.equal(report.rows.length+report.missingScenario,report.denominator);
  assert.equal(report.baselineReady,report.rows.filter(r=>r.baseline==='history_ready').length);
  assert.equal(report.preStartReady,0);assert.equal(report.targetOutcomesScored,false);assert.equal(report.activated,false);
  const accepted=new Set();
  for(const [phase,list] of [['cache',q.queue.cachedIds],['full',q.queue.downloadIds]]) {
    const p=receipt.phases[phase],s=report.summary[phase];
    assert.deepEqual(new Set([...p.accepted,...p.declined.map(r=>r.id)]),new Set(list));
    p.accepted.forEach(id=>accepted.add(id));
    assert.equal(p.duplicatesVerified,accepted.size);
    assert.deepEqual(new Set([...p.eligible,...p.ineligible.map(r=>r.id)]),accepted);
    assert.equal(s.eligibleImported,p.eligible.length);
    assert.equal(s.conditionalHistoryReady,report.rows.filter(r=>r[phase].status==='history_ready').length);
    assert.equal(s.conditionalHistoryReady+s.identityBlocked+s.historyShort,report.scenarios);
    assert(report.rows.every(r=>r[phase].status!=='history_ready'||r[phase].minimumMaps>=report.minimum));
    assert.equal(p.stable.predictions,receipt.sourceBeforeAndAfter.predictions);
    assert.equal(p.stable.artifacts,receipt.sourceBeforeAndAfter.artifacts);
  }
});
