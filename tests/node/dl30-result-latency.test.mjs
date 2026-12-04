import assert from 'node:assert/strict';
import test from 'node:test';
import {measureResultLatency} from '../../tools/research/dl30-result-latency.mjs';

const time=minutes=>new Date(Date.UTC(2026,11,4,12,minutes)).toISOString();
const first={status:'verified_provider_result',valveState:'graph_before_provider_completion',winnerTeamId:'1',
  scoreA:2,scoreB:1,providerGameIds:['10','11','12'],endedAt:time(0),sourceFetchedAt:time(3)};
const confirmed={...first,valveState:'corroborated',sourceFetchedAt:time(23)};

test('measures first observations and keeps waiting distinct from confirmation in one cycle',()=>{
  assert.equal(measureResultLatency([]).endToPandaMs,null);
  assert.equal(measureResultLatency([first]).pandaToConfirmationMs,null);
  const running={status:'unresolved',meetingStatus:'running',reason:'SERIES_NOT_FINISHED',sourceFetchedAt:time(-3)};
  const timing=measureResultLatency([running,first,{...confirmed,recordedAt:time(24)},{...confirmed,sourceFetchedAt:time(43)}]);
  assert.equal(timing.endToPandaMs,180_000);
  assert.equal(timing.pandaToConfirmationMs,1_200_000);
  assert.equal(timing.firstWaitReason,'graph_before_provider_completion');
  assert.deepEqual(timing.transitions,[
    {state:'unresolved',meetingStatus:'running',reason:'SERIES_NOT_FINISHED',sourceFetchedAt:time(-3),recordedAt:null},
    {state:'graph_before_provider_completion',meetingStatus:null,reason:null,sourceFetchedAt:time(3),recordedAt:null},
    {state:'corroborated',meetingStatus:null,reason:null,sourceFetchedAt:time(23),recordedAt:time(24)}
  ]);
  assert.equal(measureResultLatency([confirmed]).pandaToConfirmationMs,0);
  assert.equal(measureResultLatency([first,{...confirmed,orderEvidenceAt:time(24)}]).confirmedAt,time(24));
});

test('withdrawn or changed results cannot reuse their previous observation',()=>{
  const withdrawn={status:'unresolved',sourceFetchedAt:time(10)};
  assert.equal(measureResultLatency([first,withdrawn]).pandaObservedAt,null);
  assert.equal(measureResultLatency([first,withdrawn,confirmed]).pandaToConfirmationMs,0);
  const corrected={...confirmed,winnerTeamId:'2',scoreA:1,scoreB:2};
  assert.equal(measureResultLatency([first,corrected]).pandaObservedAt,time(23));
  assert.equal(measureResultLatency([first,corrected]).pandaToConfirmationMs,0);
});
