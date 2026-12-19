import assert from 'node:assert/strict';
import test from 'node:test';
import {describe,lineupReport,peerHints} from '../../tools/research/bo3-vps/status.mjs';
import {cycleLog} from '../../tools/research/bo3-vps/run.mjs';

test('service log includes only counters and never serializes operator review records',()=>{
  const result={status:'processed',page:'7',scope:'first_page',slots:[
    {status:'already_saved',id:'24'},{status:'saved',id:'25'},
    {status:'awaiting_verified_lineups',lineups:[{review:[{id:'45',name:'private',anchor:'678'}]}]}]};
  assert.deepEqual(cycleLog(result),{event:'bo3_capture',status:'processed',page:'7',meetings:3,saved:1});
  assert.equal(result.slots[2].lineups[0].review[0].anchor,'678');
  assert.deepEqual(cycleLog({status:'already_processed',page:'7'}),
    {event:'bo3_capture',status:'already_processed',page:'7'});
});

test('PC2 provides review hints only for unique dated links, regardless of the previous team',()=>{
  const team={providerTeamId:'75',boundAt:'2026-12-01T10:00:00Z',
    players:Array.from({length:5},(_,i)=>({providerPlayerId:String(10+i),accountId:String(50+i)}))};
  const snapshot={publishedAt:'2026-12-03T10:00:00Z',lineups:[team],unavailable:[]};
  assert.match(peerHints(['11'],snapshot)[0],/PandaScore 11 → Steam32 51 · команда 75 · нужна проверка/);
  assert.deepEqual(peerHints(['18'],snapshot),[]);
  assert.deepEqual(peerHints(['11'],{...snapshot,lineups:[team,team]}),[]);
  assert.deepEqual(peerHints(['11'],{...snapshot,unavailable:['75']}),[]);
  assert.deepEqual(peerHints(['11'],{...snapshot,publishedAt:'2025-01-01T00:00:00Z'}),[]);
  team.players[1].accountId='4294967296';
  assert.deepEqual(peerHints(['11'],snapshot),[]);
});

test('one row per stage and team, provider IDs only, no terminal control characters',()=>{
  const names=['41','42','43'].map(id=>({id,team:'10',stage:id==='43'?'101':'100',name:'Team\nA\u001b'}));
  const slots=names.map(t=>({id:t.id,lineups:[{team:'10',reason:'missing_links',missing:['91'],accountId:'1234'}]}));
  const result=lineupReport(slots,names);
  assert.equal(result.split('\n').length,2);
  assert.match(result,/Team A · этап 100 · 4\/5 .*PandaScore 91/);
  assert.doesNotMatch(result,/1234|\u001b/);
  assert.throws(()=>lineupReport([{id:'41',lineups:[{team:'10',missing:['bad']}]}],names));
});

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
