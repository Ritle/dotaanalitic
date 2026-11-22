import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {archivedControl,checkPilotMatch,comparePlayedSeries} from '../../tools/research/blast-ix-first-map-check.mjs';

const {input,result}=await archivedControl();
test('archived sides switch but both fives match and the winner is the whole-series winner',()=>{
  assert.equal(result.firstMapLineup,'matched');
  assert(result.maps.every(m=>Object.values(m.overlaps).join(',')==='5,5'));
  assert.deepEqual(result.score,{'137073':2,'137885':0});
  assert.equal(result.winner,'137073');
  assert.equal(result.timely,null);
});

test('issuance must precede the earliest first-map clock strictly',()=>{
  const first=Date.parse(result.maps[0].nativeStart);
  assert(first<Date.parse(input.target.scheduledAt) && first<Date.parse(result.maps[0].providerStart));
  for(const [delta,timely] of [[-1,true],[0,false],[1,false]]){
    assert.equal(comparePlayedSeries({...input,observedAt:new Date(first+delta).toISOString()}).timely,timely);
  }
});

test('a substitute, incomplete accounts and a later substitution have different audit results',()=>{
  const changed=structuredClone(input);
  changed.details[1].slots[0][1]='1';
  const later=comparePlayedSeries(changed);
  assert.equal(later.firstMapLineup,'matched');
  assert.equal(later.maps[1].lineup,'changed');
  changed.details[0].slots[0][1]='1';
  assert.equal(comparePlayedSeries(changed).firstMapLineup,'changed');
  changed.details[0].slots[0][1]=null;
  assert.equal(comparePlayedSeries(changed).firstMapLineup,'unknown');
});

test('the November 20 NAVI–OG result cannot attach to the November 23 meeting between the same teams',async()=>{
  const prefix='docs/evidence/s3-09-';
  const old=JSON.parse(await readFile(prefix+'blast-ix-native-map-sources.json')).sources.panda.rows.find(m=>m.id==='1816443');
  const target=JSON.parse(await readFile(prefix+'blast-ix-pilot-scope.json')).matches.find(m=>m.matchId==='1816446');
  assert.deepEqual(target.teams.map(t=>t.id).sort(),old.teams.map(t=>t.id).sort());
  await assert.rejects(checkPilotMatch(target.matchId,{meeting:old}),/different meeting/);
});

test('incomplete or contradictory maps cannot supply a winner',()=>{
  const incomplete=structuredClone(input);
  incomplete.details.pop();
  assert.throws(()=>comparePlayedSeries(incomplete));
  const forfeit=structuredClone(input);
  forfeit.meeting.games[0].forfeit=true;
  assert.throws(()=>comparePlayedSeries(forfeit));
  const wrong=structuredClone(input);
  wrong.meeting.games[0].winner='137885';
  assert.throws(()=>comparePlayedSeries(wrong));
});
