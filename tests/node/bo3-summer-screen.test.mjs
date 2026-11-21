import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { groupsFrom, verifiedSlots } from '../../tools/research/bo3-summer-screen.mjs';

test('first map uses timestamps and native slots, missing and anonymous accounts stay unavailable',()=>{
  const row={leagueid:18375,series_type:1,series_id:'321',match_id:'203',start_time:99};
  const games=[row,{...row,match_id:'201',start_time:42},{...row,match_id:'202',series_type:3}];
  assert.deepEqual(groupsFrom(games,'18375').get('321').map(r=>r.match_id),['201','203']);
  assert.throws(()=>groupsFrom([row,row],'18375'));
  const slots=[0,1,2,3,4,128,129,130,131,132].map((slot,i)=>[slot,String(i+1)]);
  assert(verifiedSlots(slots));
  assert(!verifiedSlots(slots.slice(1)));
  assert(!verifiedSlots([...slots.slice(0,9),[132,slots[0][1]]]));
  assert(!verifiedSlots([...slots.slice(0,9),[132,'4294967295']]));
  assert(!verifiedSlots([...slots.slice(0,9),[5,'10']]));
});

test('historical scope keeps exposure, coverage, and independent admission separate', async()=>{
  const result=JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-summer-screen.json',import.meta.url)));
  const ewc=result.editions['18375'], snow=result.editions['18359'];
  assert(snow.editionExposed && snow.potentialWithHistory===0);
  assert(ewc.observedBo3===17 && ewc.overlap===4);
  assert.equal(ewc.potentialWithHistory,ewc.rows.filter(r=>r.exactMembership&&!r.archiveOverlap&&r.input.ready).length);
  assert(!ewc.rows.some(r=>r.input.reasons.includes('LINEUP_AFTER_SNAPSHOT')));
  assert(result.candidateWindows.length===26 && result.candidateWindows.every(w=>!w.viable));
  assert(!result.registered && result.targetSeriesScored===0);
});
