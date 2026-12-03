import assert from 'node:assert/strict';
import test from 'node:test';
import {compareCycle} from '../../tools/research/dl30-shadow-cycle.mjs';
import {findFirstPairs} from '../../tools/research/dl30-first-pair-query.mjs';

const cutoff='2026-12-03T22:19:42.038069Z';
const input={meeting:{providerMatchId:'11',scheduledAt:'2026-12-04T11:00:00.000Z',
  opponents:[{providerTeamId:'8'},{providerTeamId:'7'}]},page:{id:'199',cutoff},
  checkedAt:cutoff,sides:[{players:['1','2','3','4','5']},{players:['6','7','8','9','10']}],
  feature:{fingerprint:'example'},status:'ready',forecastIssued:false};
const receipt=(patch={})=>({name:'11-7-8.json',bytes:JSON.stringify({input,mode:'automatic',
  format:'dl30-first-pair-input-v1',preparedAt:'2026-12-03T22:20:00.000Z',preparedBeforeScheduledStart:true,...patch})});

test('shadow compares the discovered set, original lineup, microsecond cutoff and complete features',async()=>{
  assert.equal(await compareCycle([input],[receipt()]),1);
  for (const [field,value] of [['checkedAt','2026-12-03T22:19:42.038068Z'],['sides',input.sides.toReversed()],
    ['feature',{...input.feature,unexpected:1}]]){
    await assert.rejects(compareCycle([{...input,[field]:value}],[receipt()]),new RegExp('differs in '+field));
  }
  await assert.rejects(compareCycle([input],[]),/does not cover/);
  await assert.rejects(compareCycle([input],[receipt(),receipt()]),/missing from discovery or duplicated/);
  await assert.rejects(compareCycle([],[receipt()]),/missing from discovery/);
  await assert.rejects(compareCycle([input],[receipt({preparedAt:input.meeting.scheduledAt})]));
});

test('latest stale or missing schedule exits before discovering meetings',async()=>{
  for (const [rows,reason] of [[[],'schedule_missing'],[[{id:'12',fetched:'2026-12-04T00:00:00.000Z',
    checked:'2026-12-04T00:05:00.000001Z'}],'SCHEDULE_SOURCE_STALE']]) {
    let queries=0;
    const result=await findFirstPairs({query:async()=>{queries++;return {rows};}});
    assert.equal(result.reason,reason);
    assert.equal(queries,1);
    assert.deepEqual(result.pairs,[]);
  }
});
