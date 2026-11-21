import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { reconcile } from '../../tools/research/bo3-dl25-map-link.mjs';

const report=JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-dl25-spirit-chimera-map-link.json',import.meta.url)));

test('replays three native maps, real slots and each source clock independently',()=>{
  const input=structuredClone(report.input);
  input.panda.games.reverse(); // Position, never array index, determines the map.
  const result=reconcile(input);
  assert.deepEqual(result,report.result);
  assert.deepEqual([result.pandaScheduleMinusStartSeconds,result.pandaGameOneMinusStartSeconds],[230,383]);
  assert.equal(result.preStartLineupVerified,false);
  assert.equal(result.independent,false);
});

test('ambiguous durations, wrong parent, winner or native map order cannot establish the link',()=>{
  for (const change of [x=>x.valve.bo3Slots.push({nodeId:'999',durations:[4295,1508,4937]}),
    x=>{x.panda.games[1].parent=x.canonical.maps[1].id;},x=>{x.panda.games[1].winner=x.panda.games[0].winner;},
    x=>x.valve.seriesInfo.match_ids.reverse(),x=>{x.panda.games[0].forfeit=null;},
    x=>{x.canonical.maps[0].is_pro=null;},x=>{x.canonical.receipts=[];}]) {
    const input=structuredClone(report.input); change(input); assert.throws(()=>reconcile(input));
  }
});

test('an account, side or native slot conflict fails even when the series score agrees',()=>{
  for (const change of [x=>{x.players[0].account=x.players[1].account;},
    x=>{x.players[0].linked_account='999';},x=>{x.players[0].side='dire';},
    x=>{x.players[0].slot=128;},x=>{x.receipts[0].players[0].account='999';}]) {
    const input=structuredClone(report.input); change(input.canonical); assert.throws(()=>reconcile(input));
  }
});
