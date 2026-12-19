import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {sha} from '../../tools/research/research-inputs.mjs';
import {membership,queryFor,reviewSeries,checkProjection} from '../../tools/research/bo3-vps/league-history-guard.mjs';

const groups={'9':['101','102']};
const rows=[['101','8','9',100,1,'4','5',1],['102','8','9',200,1,'5','4',1]];
function packet(games=rows,n=games.length) {
  const body=JSON.stringify({err:null,rowCount:1,rows:[{n,games}]});
  return {query:queryFor(groups),body,sha256:sha(body),fetchedAt:'2026-01-01T00:00:00.000Z'};
}
const state={listedMaps:['101','102'],listedSeries:['9'],claims:null,archive:[],reservedMaps:[],reservedSeries:[]};
const check=(delta={},games=rows)=>reviewSeries(games,{...state,...delta});

test('rejects different siblings, league, lobby, duplicated positions and mixed pairs before using archives',()=>{
  assert.deepEqual(membership(packet(),groups,'8'),rows);
  for(const games of [[rows[0]],[rows[0],rows[0]],[...rows,['103','8','9',201,1,'4','5',1]],
    ...[[1,'7'],[2,'11'],[3,0],[4,0],[5,'7'],[6,'5'],[7,0]].map(([i,v])=>[rows[0],rows[1].with(i,v)])]){
    assert.throws(()=>membership(packet(games),groups,'8'));
  }
  assert.throws(()=>queryFor({'9,10':['101']}));
  assert.throws(()=>membership(packet(rows,3),groups,'8'));
  assert.throws(()=>membership({...packet(),body:'{}'},groups,'8'));
});

test('a single protected sibling or a missing exposure blocks the whole group, even with archived data',()=>{
  for(const change of [{listedMaps:['101']},{listedSeries:[]},{reservedMaps:['102']},{reservedSeries:['9']},
    {claims:[{namespace:'map',id:'102'}]},{claims:[{namespace:'opendota_series',id:'9'}]}]){
    const result=check({...change,archive:['101','102']});
    assert.equal(result.action,'hold');
    assert.deepEqual(result.maps,['101','102']);
    assert(result.reasons.length);
  }
  assert.equal(check({archive:['101']}).action,'hold');
  assert.equal(check({archive:['101','102']}).action,'review_archive');
  assert.equal(check({archive:['101','102']}).claimsChecked,false);
  assert.equal(check({claims:[]}).claimsChecked,true);
  assert.equal(check({claims:[]}).action,'hold');
  assert(check({},[rows[0]]).reasons.includes('FORMAT_COUNT_MISMATCH'));
});

test('only the pinned slot projection is reusable, synthetic duplicates and wrong sides are rejected',()=>{
  const players=[0,1,2,3,4,128,129,130,131,132].map(slot=>({player_slot:slot,account_id:slot+100}));
  const map={match_id:101,leagueid:8,series_id:9,start_time:100,series_type:1,radiant_team_id:4,dire_team_id:5,players};
  const source={provider:'opendota',endpoint:'/matches/101',knownAt:null,fetchedAt:'2026-01-01T00:00:00.000Z',payloadSha256:'a'.repeat(64)};
  function receipt(projection) {
    return {projection,source,sourceIssues:[],projectionSha256:sha(JSON.stringify(projection))};
  }
  assert.equal(checkProjection(receipt(map),rows[0]).length,10);
  for(const delta of [{series_id:7},{dire_team_id:6},{match_id:102},{players:players.slice(1)},
    {players:players.with(0,{player_slot:0,account_id:101})},{players:players.with(0,{player_slot:9,account_id:100})}])
    assert.throws(()=>checkProjection(receipt({...map,...delta}),rows[0]));
  assert.throws(()=>checkProjection({...receipt(map),projectionSha256:'b'.repeat(64)},rows[0]));
});

test('recorded decisions partition the previous league gaps exactly and never authorize downloads',async()=>{
  const file=async suffix=>readFile(new URL('../../docs/evidence/s3-09-league-20359'+suffix+'.json',import.meta.url));
  const parent=await file(''),r=JSON.parse(await file('-guard'));
  assert.equal(sha(parent),r.parentSha);
  const expected=JSON.parse(parent).absentWithSeries;
  assert.equal(r.decisions.length,Object.keys(expected).length);
  assert.deepEqual(Object.fromEntries(r.decisions.map(g=>[g.series,g.maps])),expected);
  assert(r.decisions.every(g=>g.action===(g.reasons.length?'hold':'review_archive')));
  const arch=r.decisions.filter(g=>g.action==='review_archive');
  assert.deepEqual(arch.map(g=>g.series),r.sources.r4Series);
  assert.deepEqual(arch.flatMap(g=>g.maps),[r.archive.map]);
  assert.deepEqual(r.sources.listedMaps,[r.archive.map]);
  assert.equal(r.archive.known+r.archive.unresolved.length,10);
  assert(r.decisions.every(g=>g.claimsChecked===r.registry.claimsInstalled));
});
