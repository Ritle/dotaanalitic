import assert from 'node:assert/strict';
import test from 'node:test';
import {scoreRound} from '../../tools/research/bo5-historical-upper.mjs';

const info={type:1,seriesId:'99',maps:['11','12','13']};
function maps(){
  return info.maps.map((id,i)=>({matchId:id,conflictFields:[],discoverySplit:'calibration',
    facts:{providerSeriesId:'99',startedAt:new Date((i+1)*3600000).toISOString(),sourcePro:true,completed:true,
      leagueId:'88',radiantTeamId:i===2?'2':'1',direTeamId:i===2?'1':'2',radiantWon:i===0}}));
}
test('counts by team after a side swap and restores map order',()=>{
  const scored=scoreRound(info,maps().reverse(),'88',2);
  assert.deepEqual(scored.wins,{'1':2,'2':1});
  assert.equal(scored.winner,'1');
});
test('rejects protected splits, incomplete membership, ambiguous results and maps after clinch',()=>{
  for(const change of [
    a=>{a[1].discoverySplit='test';},a=>a.pop(),a=>a.push(a[2]),
    a=>{a[1].facts.radiantWon=null;},a=>{a[1].facts.radiantWon=true;},
    a=>{a[1].facts.startedAt=a[0].facts.startedAt;},a=>{a[1].conflictFields=['radiantWon'];}
  ]){
    const fixture=maps();
    change(fixture);
    assert.throws(()=>scoreRound(info,fixture,'88',2));
  }
});
