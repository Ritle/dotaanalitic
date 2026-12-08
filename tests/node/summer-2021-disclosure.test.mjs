import test from 'node:test';
import assert from 'node:assert/strict';
import {assessMeeting} from '../../tools/research/summer-2021-disclosure.mjs';

const match=(meetingId,ids,day)=>({meetingId,opponents:ids.map(id=>({id})),beginAt:`2021-06-${day}T08:00:00Z`,endAt:`2021-06-${day}T10:00:00Z`});
const upper=match('1',[11,22],18);
const rematch={route:'win',child:match('3',[22,11],20)};
const lower={route:'loss',child:match('2',[22,33],19)};

test('a rematch alone is ambiguous and a verified loser route resolves the upper final',()=>{
  assert.equal(assessMeeting(upper,[rematch]).possibleWinningSides,2);
  const result=assessMeeting(upper,[rematch,lower]);
  assert.equal(result.possibleWinningSides,1);
  assert.deepEqual(result.routes.map(e=>e.possibleWinningSides),[2,1]);
});
test('absent edges remain ambiguous and contradictory, duplicated or early edges fail',()=>{
  assert.equal(assessMeeting(upper,[]).possibleWinningSides,2);
  assert.throws(()=>assessMeeting(upper,[lower,lower]));
  assert.throws(()=>assessMeeting(upper,[lower,{route:'win',child:match('4',[22,44],20)}]));
  assert.throws(()=>assessMeeting(upper,[{route:'win',child:match('2',[11,44],17)}]));
});
