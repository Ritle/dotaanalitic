import test from 'node:test';
import assert from 'node:assert/strict';
import {canonicalSides,historyBefore,score} from '../../tools/research/bo3-canonical-elo-development.mjs';

const slots = Array.from({length:10},(_,i)=>({accountId:String(10+i)}));
const owners = new Map(slots.map(({accountId},i)=>[accountId,String(i+1)]));
owners.set('20','1');
const sides = {teamA:slots.slice(0,5),teamB:slots.slice(5)};
const target = {...canonicalSides(sides,owners,true),seriesKey:'opendota:20',mapIds:['20'],cutoffAtUs:'20'};

test('one Elo state updates on both Steam32s and scores a target opening with either account',()=>{
  const maps = Array.from({length:5},(_,i)=>{
    const teamA = [{accountId:i<2 ? '10':'20'},...sides.teamA.slice(1)];
    return {...canonicalSides({...sides,teamA},owners),isPro:true,teamAWon:true,seriesKey:'opendota:5',
      matchId:String(100+i),startedAtUs:String(2*i+1),completedAtUs:String(2*i+2)};
  });
  const states = score(maps,target);
  assert.equal(states.teamA[0].completedMaps,5);
  assert(states.teamA[0].rating>1500 && states.candidate>0.5);
  assert.equal(score(maps,{...target,teamA:[{accountId:'20',playerId:'1'},...target.teamA.slice(1)]}).candidate,states.candidate);
  assert.equal(score(maps.slice(1),target).candidate,null);
  assert.throws(()=>score([...maps,maps[0]],target),/duplicate/);
});

test('unverified historical accounts stay separate and cannot identify target players',()=>{
  const teamA = [{accountId:'99'},{accountId:'98'},...sides.teamA.slice(2)];
  assert.deepEqual(canonicalSides({...sides,teamA},owners).teamA.slice(0,2).map(p=>p.playerId),['-99','-98']);
  assert.equal(canonicalSides({...sides,teamA},owners,true),null);
  assert.equal(canonicalSides({...sides,teamA:[{accountId:'20'},...sides.teamA.slice(0,4)]},owners),null);
});

test('a completed map waits for the last known sibling strictly before the target',()=>{
  const map = {startedAtUs:'10',completedAtUs:'12'};
  assert(historyBefore(map,19n,'20'));
  for (const end of [20n,21n,11n,null]) assert(!historyBefore(map,end,'20'));
});
