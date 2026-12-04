import assert from 'node:assert/strict';
import test from 'node:test';
import {summarizeBO3} from '../../tools/research/dl30-results-summary.mjs';

const candidate='example',spec='a'.repeat(64),at='2026-12-04T10:00:00Z';
const confirmed={candidateId:candidate,specSha256:spec,sourceFetchedAt:at,scoreStatus:'scored',status:'verified_provider_result',
  valveState:'corroborated',reason:'TIMELY_CROSSCHECKED_RESULT',beforeSchedule:true,beforeFirstMap:true,correct:true,
  lineups:{status:'matched'}};
const row=(meetingId,changes={})=>({...confirmed,meetingId,...changes});
const summarize=rows=>summarizeBO3(rows,candidate,spec);

test('accuracy counts one timely series verdict and retains all lineup groups in the denominator',()=>{
  const {total,byLineup,latestEvidenceAt}=summarize([
    row('1'),row('2',{correct:false,lineups:{status:'account_difference'}}),
    row('3',{lineups:undefined}),row('4',{status:'unresolved',meetingStatus:'running'}),
    row('5',{valveState:undefined,reason:'TIMELY_PROVIDER_RESULT'}),row('6',{scoreStatus:'skipped'}),
    row('7',{reason:'WITNESS_MISSING'}),row('8',{beforeSchedule:false}),row('9',{beforeFirstMap:false}),
    row('10',{correct:null}),row('11',{correct:false,specSha256:'b'.repeat(64)}),
    row('12',{candidateId:'another',sourceFetchedAt:'2026-12-05T00:00:00Z'})
  ]);
  assert.deepEqual(total,{series:10,correct:2,incorrect:1,pending:2,skipped:1,excluded:4,evaluated:3,accuracy:2/3});
  assert.equal(byLineup.matched.evaluated,1);
  assert.equal(byLineup.account_difference.accuracy,0);
  assert.equal(byLineup.unconfirmed.accuracy,1);
  assert.equal(latestEvidenceAt,at);
});

test('empty samples have no rate and changed opponents cannot count a meeting twice',()=>{
  assert.equal(summarize([]).total.accuracy,null);
  assert.equal(summarize([]).latestEvidenceAt,null);
  const {total,byLineup}=summarize([row('1',{teamB:'old'}),row('1',{teamB:'new'}),
    row('2',{status:'unresolved',reason:'SERIES_TECHNICAL_OR_ADVANTAGE'}),
    row('3',{status:'unresolved',meetingStatus:'canceled'}),row('4',{status:'awaiting_observation',lineups:undefined})]);
  assert.deepEqual(total,{series:4,correct:0,incorrect:0,pending:1,skipped:0,excluded:3,evaluated:0,accuracy:null});
  assert.equal(byLineup.unconfirmed.excluded,1);
  assert.equal(byLineup.unconfirmed.pending,1);
});
