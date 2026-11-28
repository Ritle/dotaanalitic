import assert from 'node:assert/strict';
import test from 'node:test';
import {member} from '../../tools/research/bo5-development-baseline.mjs';

const maps=['11','12','13'].map((id,i)=>({id,isPro:true,externalLeague:'7',
  startedAt:`2025-01-01T0${i}:00:00Z`,outcome:{status:'verified',completedAt:`2025-01-01T0${i}:40:00Z`}}));
const mapIds=maps.map(m=>m.id);
const edition={seriesId:'99',nativeSeriesId:'99',leagueId:'7',mapIds,nativeMapIds:mapIds,
  earliestObservedMap:'11',fullSeries:true,firstMapFiveEach:true,exposed:true,terminal:true,completeInventory:true};
const audited={providerSeriesId:'99',bestOf:5,terminalObserved:true,mapIds,observedFirstMapAt:maps[0].startedAt,observedWinnerTeamId:'20'};
const group={providerSeriesId:'99',bestOf:5,mapIds,maps:[...maps].reverse()};

test('anchors the reconstructed meeting to its earliest actual map and terminal outcome',()=>{
  const target=member(edition,audited,group);
  assert.equal(target.verifiedSeriesStartAt,maps[0].startedAt);
  assert.equal(target.completedAt,maps[2].outcome.completedAt);
  assert.equal(target.winnerTeamId,'20');
});
test('rejects a partial native inventory, repeated map, wrong first five or unverified outcome',()=>{
  for(const patch of [{nativeMapIds:mapIds.slice(1)},{mapIds:['11','11','13']},{earliestObservedMap:'12'},{exposed:false}])
    assert.throws(()=>member({...edition,...patch},audited,group));
  assert.throws(()=>member(edition,audited,{...group,maps:maps.slice(1)}));
  assert.throws(()=>member(edition,audited,{...group,maps:[{...maps[0],isPro:null},...maps.slice(1)]}));
  assert.throws(()=>member(edition,{...audited,terminalObserved:false},group));
});
