import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {exactBackgroundScope,playerCoverage,providerBody} from '../../tools/research/prepare-dl20-background-receipts.mjs';

const maps=Array.from({length:10},(_,i)=>String(7000000000+i));
const chosen=[maps.slice(0,3),maps.slice(3,6),maps.slice(6,8),maps.slice(8)].map((maps,i)=>({seriesId:String(10+i),maps}));

test('background scope rejects every target sibling and duplicate history map', ()=>{
  assert.deepEqual(exactBackgroundScope(chosen,['8000000000']),maps);
  assert.throws(()=>exactBackgroundScope(chosen,[maps[7]]),/target map/);
  const x=structuredClone(chosen);
  x[1].maps[0]=maps[0];
  assert.throws(()=>exactBackgroundScope(x,[]),/invalid expected/);
});

test('provider receipt binds its exact query, map scope and body bytes', ()=>{
  const body='{"rows":[]}';
  const base={provider:'opendota',endpoint:'https://api.opendota.com/api/explorer',query:'locked',
    bodySha256:createHash('sha256').update(body).digest('hex'),body,requestedMapIds:maps};
  const match=x=>providerBody(x,'opendota',base.endpoint,base.query,maps);
  assert.deepEqual(match(base),{rows:[]});
  assert.throws(()=>match({...base,requestedMapIds:maps.slice(0,9)}),/scope differs/);
  assert.throws(()=>match({...base,body:'{}'}),/unexpected provider/);
  assert.throws(()=>match({...base,query:'broader'}),/unexpected provider/);
});

test('every one of ten distinct players needs the minimum without double counting slots', ()=>{
  const wanted=Array.from({length:10},(_,i)=>String(i+1));
  const map={teamA:wanted.slice(0,5).map(playerId=>({playerId})),teamB:wanted.slice(5).map(playerId=>({playerId}))};
  assert.equal(playerCoverage(wanted,Array(5).fill(map),5).passed,true);
  assert.equal(playerCoverage(wanted,Array(4).fill(map),5).minimumFound,4);
  const shadow={...map,teamB:[...map.teamB.slice(0,4),{playerId:'1'}]};
  assert.throws(()=>playerCoverage(wanted,[shadow],1),/invalid historical/);
});
