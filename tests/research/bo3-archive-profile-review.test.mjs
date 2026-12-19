import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkHistory,earlierTeammates,shortlist} from '../../tools/research/bo3-vps/archive-profile-review.mjs';

const match={map:'8',start:100,series:'15'};
const archive={map:'8',unresolved:[{slot:128,account:'40'},{slot:132,account:'42'}]};
const target=archive.unresolved.map(p=>({...p,...match,league:'11'}));
const check=rows=>checkHistory(rows,archive,match,'11');
const previous=target.map(p=>({...p,map:'4',series:'10',start:90}));

test('shortlist keeps one map for two players, preserves missing series and excludes other leagues and later starts',()=>{
  const games=check([...target,...previous.map(p=>({...p,series:null})),
    {...previous[0],map:'6',league:'10'},{...previous[1],map:'9',start:101}]);
  assert.deepEqual(shortlist(games,100,new Set(['11'])),[{map:'4',league:'11',series:null,start:90}]);
});

test('archive positions match by account and slot regardless of order',()=>{
  const games=check([...target,...previous].reverse());
  assert.equal(games.size,2);
  assert.deepEqual(earlierTeammates(games,100),[{map:'4',league:'11',side:'dire',accounts:['40','42']}]);
});

test('missing, swapped or different tournament positions fail closed',()=>{
  assert.throws(()=>check(target.slice(1)),/slot mismatch/);
  assert.throws(()=>check(target.map(p=>({...p,slot:p.slot===128?132:128}))),/slot mismatch/);
  for(const delta of [{league:'1'},{start:99},{series:null}]) {
    assert.throws(()=>check(target.map(p=>({...p,...delta}))),/metadata mismatch/);
  }
});

test('duplicate players, repeated slots and inconsistent earlier matches are rejected',()=>{
  for(const delta of [{account:'40'},{slot:128},{start:89},{league:'12'},{series:'12'}]) {
    assert.throws(()=>check([...target,previous[0],{...previous[1],...delta}]),/duplicate position|inconsistent history/);
  }
});

test('opposing sides, equal or later starts and single observations add no co-play',()=>{
  const games=check([...target,previous[0],{...previous[1],slot:4},...previous.map(p=>({...p,map:'9',start:101}))]);
  assert.deepEqual(earlierTeammates(games,100),[]);
  assert.deepEqual(earlierTeammates(check([...target,previous[0]]),100),[]);
  assert.deepEqual(earlierTeammates(check([...target,...previous.map(p=>({...p,slot:p.slot-128}))]),100)[0].side,'radiant');
});
