import assert from 'node:assert/strict';
import test from 'node:test';
import {bindParticipants} from '../../tools/research/reconcile-elite24.mjs';

const first={meetingId:'101',teams:['1','2'],nativeTeams:['30','20']};
const second={meetingId:'102',teams:['3','1'],nativeTeams:['40','20']};
test('binds two-sided team IDs from independent opponents regardless of ordering',()=>{
  const {resolved,witnesses}=bindParticipants([first,second]);
  assert.deepEqual(Object.fromEntries(resolved),{'1':'20','2':'30','3':'40'});
  assert.deepEqual(witnesses.get('1'),['101','102']);
});
test('two rematches of the same pair cannot identify either provider team',()=>{
  assert.throws(()=>bindParticipants([first,{...first,meetingId:'103',nativeTeams:['20','30']}]),/Unresolved/);
});
test('conflicting evidence and duplicate native identity stop the reconciliation',()=>{
  assert.throws(()=>bindParticipants([first,{...second,nativeTeams:['50','40']}]),/Conflicting/);
  assert.throws(()=>bindParticipants([first,second,{meetingId:'104',teams:['1','4'],nativeTeams:['20','30']}]),
    /Two provider teams/);
});
