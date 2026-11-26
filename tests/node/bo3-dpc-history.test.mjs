import assert from 'node:assert/strict';
import test from 'node:test';
import {eligibleGroups,screenRoster} from '../../tools/research/review-bo3-dpc-history.mjs';

const slots = [0,1,2,3,4,128,129,130,131,132].map((player_slot,i) => ({player_slot,account_id:String(100+i)}));
const ten = slots.map(p => p.account_id);
const identity = new Map(ten.map(a => [a,a]));
const maps = Array.from({length:5},(_,i) => ({match_id:String(1000+i),leagueid:123,series_id:String(i+1),
  radiant_team_id:7,dire_team_id:8,start_time:100+i*10,duration:5,slots}));
const protect = {maps:new Set(),series:new Set()};
const scan = (rows,ids=identity,block=protect) => eligibleGroups(rows,block,new Set([123]),ids);

test('only earlier completed series count, including the fifth map threshold',() => {
  const groups = scan(maps).accepted;
  assert.equal(screenRoster(ten,145,groups,identity).fiveNumeric,false);
  assert.equal(screenRoster(ten,146,groups,identity).fiveVerified,true);
  assert.equal(screenRoster(ten.toReversed(),146,groups,identity).fiveVerified,true);
  assert.equal(screenRoster(ten,100,[],identity).shortHistory.length,10);
});
test('a protected map excludes its siblings and a protected native series excludes every map',() => {
  const siblings = [maps[0],{...maps[1],series_id:'1'}];
  for (const block of [{maps:new Set(['1001']),series:new Set()},{maps:new Set(),series:new Set(['1'])}]) {
    const {accepted,rejected} = scan(siblings,identity,block);
    assert.equal(accepted.length,0);
    assert.deepEqual(rejected[0].reasons,['protected']);
  }
});
test('ambiguous account, canonical collision and invalid slots cannot establish verified history',() => {
  const ids = new Map(identity);
  ids.delete(ten[0]);
  for (const links of [ids,new Map([...identity,[ten[0],ten[1]]])]) {
    const report = screenRoster(ten,146,scan(maps,links).accepted,links);
    assert(report.fiveNumeric && !report.fiveVerified);
  }
  for (const bad of [null,slots.slice(1),slots.map(p => ({...p,account_id:'33'}))]) {
    assert.deepEqual(scan([{...maps[0],slots:bad}]).rejected[0].reasons,['invalid_slots']);
  }
  assert.throws(() => scan([maps[0],maps[0]]),/Duplicate/);
});
test('ongoing sibling withholds whole group and mismatched opponents invalidate it',() => {
  const group = maps.map(m => ({...m,series_id:'1'}));
  assert(screenRoster(ten,144,scan(group).accepted,identity).shortHistory.every(p => p.numeric===0));
  const concurrent = group.map(m => ({...m,start_time:100}));
  assert.deepEqual(scan(concurrent).rejected[0].reasons,['overlapping_maps']);
  group[1].dire_team_id = 99;
  assert.deepEqual(scan(group).rejected[0].reasons,['invalid_opponents']);
});
