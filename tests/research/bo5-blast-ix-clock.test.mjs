import assert from 'node:assert/strict';
import {test} from 'node:test';
import {review,extendCatalogue,projectGrid} from '../../tools/research/bo5-blast-ix-clock.mjs';

const feeders=[{route:'upper',node:2},{route:'lower',node:3}];
const scope={fixture:{matchId:'11',editionId:'12',stageId:'13',teamIds:[]},league:'9',node:1,feeders};
const at=n=>new Date(n*1000).toISOString();
function example(){
  const teams=['41','42'],maps=['678'];
  return {panda:{match:'11',edition:'12',stage:'13',format:5,title:'Grand Final: A vs B',status:'running',
    forfeit:false,teams:['31','32'],games:[{position:1,status:'finished',forfeit:false,begin:at(105),end:at(205),direct:[]},
    {position:2,status:'running',begin:at(225),end:null,direct:[]}]},
    grid:{league:'9',node:{id:1,series:'44',started:true,teams:[...teams].reverse(),maps,feeders},
    finals:[{id:'44',teams,start:100,maps}]},
    maps:[{match_id:'678',series_id:'44',leagueid:'9',series_type:2,start_time:100,duration:100,radiant_team_id:'41',dire_team_id:'42'}],
    sources:{panda:{fetchedAt:at(240)},valve:{fetchedAt:at(241)},openDota:{fetchedAt:at(242)}}};
}
test('a finished first map can be bound during game two, with unordered native teams and no direct Panda ID',()=>{
  const v=review(scope,example());assert.equal(v.status,'verified');assert.equal(v.firstMap,'678');
  assert.equal(v.firstMapAt,at(100));assert.equal(v.providerDifferenceSeconds,5);
});
test('a pending, ambiguous or inconsistent bracket exposes no map ID or cutoff',()=>{
  const pending=example();pending.grid=projectGrid({info:{league_id:9}});
  assert.equal(review(scope,pending).reason,'native_final_missing_or_inconsistent');
  for(const edit of [x=>x.grid.node=null,x=>x.grid.node.started=false,x=>x.grid.finals.push(x.grid.finals[0]),
    x=>x.grid.node.feeders=[],x=>x.grid.node.maps=['679'],x=>x.grid.node.series='0',x=>x.grid.league='99']){
    const x=example();edit(x);const v=review(scope,x);assert.equal(v.status,'unavailable');assert.equal(v.firstMap,null);assert.equal(v.firstMapAt,null);
  }
});
test('fails closed for wrong scope, ordinal, direct ID, time, duration, teams and duplicate native rows',()=>{
  for(const edit of [x=>x.panda.stage='14',x=>x.panda.games[0].position=2,x=>x.panda.games[0].direct=['777'],
    x=>x.panda.games[0].begin=at(201),x=>x.maps[0].series_id='55',x=>x.maps[0].dire_team_id='99',
    x=>x.maps[0].start_time=99,x=>x.maps[0].duration=0,x=>x.maps.push(x.maps[0]),x=>x.sources.openDota.fetchedAt=at(101)]){
    const x=example();edit(x);assert.equal(review(scope,x).status,'unavailable');
  }
});
test('catalogue extension is scoped to the missing clock and preserves the frozen parent',()=>{
  const blank={matchId:'11',stage:'13',teams:[],firstMap:null,firstMapAt:null,nativeSeries:null,nativeLeague:null};
  const original={format:'bo5-bound-map-clocks-v1',inputs:{},rows:[blank,{...blank,matchId:'77'}]};
  const v=review(scope,example()),next=extendCatalogue(original,scope,v,'a'.repeat(64));
  assert.equal(original.rows[0].firstMap,null);assert.equal(next.rows[0].firstMap,'678');
  assert.deepEqual(next.rows[1],original.rows[1]);
  assert.throws(()=>extendCatalogue(next,scope,v,'a'.repeat(64)));
  assert.throws(()=>extendCatalogue(original,scope,{status:'unavailable'},'a'.repeat(64)));
});
test('two native maps compatible with the Panda map-one interval leave the clock unresolved',()=>{
  const x=example();x.grid.node.maps.push('679');
  x.maps.push({...x.maps[0],match_id:'679',start_time:201,duration:18});
  assert.equal(review(scope,x).reason,'ambiguous_game_interval');
});
