import assert from 'node:assert/strict';
import test from 'node:test';
import {describe} from '../../tools/research/bo3-vps/status.mjs';

test('watchdog output limits details to affected IDs, without probabilities or private fields',()=>{
  const text=describe({code:'forecast_at_risk',meetings:['42'],slots:[
    {id:'41',status:'already_saved',candidate:0.72},{id:'42',status:'awaiting_verified_lineups'}]});
  assert.match(text,/1 из 2 BO3/);
  assert.match(text,/42 · нет подтверждённых составов/);
  assert.doesNotMatch(text,/41|0.72/);
  assert.throws(()=>describe({meetings:['malformed']}));
});
test('client detects silence even if the last server alert said OK',()=>{
  assert.match(describe({stalled:true,code:'ok'}),/Нет обработки/);
  assert.match(describe({code:'collector_failed'}),/Ошибка сборщика/);
  assert.match(describe({code:'timer_disabled'}),/Таймер выключен/);
});
