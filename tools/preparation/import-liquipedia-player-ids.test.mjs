import {test} from 'node:test';
import assert from 'node:assert/strict';
import {convertPlayerIds} from './import-liquipedia-player-ids.mjs';
import {playerIdDirectory} from '../../apps/api/dist/modules/upcoming/liquipedia-player-ids.js';

const at='2025-01-10T00:00:00.000Z';
test('converts an offline module excerpt without confusing playerlink, flags or comments with names',()=>{
 const rows=[
  'return {',
  " ['112'] = {flag = 'Test', player = 'Example', playerlink='Other'}, -- test",
  ' ["113"] = {player="example"},',
  " ['114'] = {player='例子'},",
  '}'
 ];
 const {data,summary}=convertPlayerIds(rows.join('\r\n'),at);
 assert.equal(summary.names,2);
 assert.equal(summary.records,3);
 assert.deepEqual(playerIdDirectory(data).find('Example').map(p=>p.id),['112','113']);
 assert.deepEqual(convertPlayerIds(JSON.stringify(data.players),at).summary,summary);
});
test('refuses executable syntax, partial exports, anonymous accounts and unreviewed dates',()=>{
 for(const bad of ["['1']={player=someCall()}","['2']={player='Synthetic',evil=fn()}",
  "['3']={player='test',player='second'}","['4']={playerlink='other'}",
  "['4294967295']={player='hidden'}","--[[","<html>",'[]'])
  assert.throws(()=>convertPlayerIds("['5']={player='OK'},\n"+bad,at));
 assert.throws(()=>convertPlayerIds("['5']={player='OK'}",'2999-01-01T00:00:00.000Z'));
});
