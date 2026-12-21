import test from 'node:test';
import assert from 'node:assert/strict';
import {sha} from '../../../research/research-inputs.mjs';
import {members,membershipQuery,review,summarize,coverageQuery,availability,roleCheckQuery,checkRoles} from './audit.mjs';

function example(){
  // Synthetic: side switch, second map not in the original player index.
  const maps=['9007199254740993','9007199254740994'];
  const games=maps.map((id,i)=>[id,'7','8',100+i,1,i?'12':'11',i?'11':'12',1,'professional','Example']);
  const grids=[{league:'7',entries:[{series:'8',maps,type:1,teams:['12','11']}],nodes:[]}];
  const registry={protectedLeagues:[],claims:null,reservedMaps:[],reservedSeries:[],
    r4Maps:maps,r4Series:['8'],listedMaps:[],listedSeries:[],pointers:[]};
  const receipt={seeds:[{id:maps[0],start:100,league:'7',tier:'professional'}],
    query:membershipQuery([maps[0]]),fetchedAt:'2026-12-21T00:00:00Z'};
  return {games,grids,registry,maps,receipt};
}
function read(games,receipt){
  const body=JSON.stringify({err:null,rowCount:1,rows:[{n:games.length,games}]});
  return members({...receipt,body,sha256:sha(body)});
}

test('whole series with side switch and r4 coverage stays review only even without a claims schema',()=>{
  const {games,grids,registry,receipt,maps}=example();
  const result=review(read(games,receipt),grids,registry);
  assert.deepEqual(result[0].maps,maps);
  assert.equal(result[0].decision,'review_only');
  assert.equal(result[0].completed,false);
  const report=summarize(result,{observations:[],fives:[]},registry);
  assert.equal(report.admitted,0);
  assert.equal(report.claimsInstalled,false);
  assert.equal(report.reviewMaps,2);
  const ops={observations:[],fives:[{name:'example',ids:[maps[0]]}]};
  assert.deepEqual(summarize(result,ops,registry).byFive[0].wholeSeries,[]);
  ops.fives[0].ids=maps;
  assert.deepEqual(summarize(result,ops,registry).byFive[0].wholeSeries,['8']);
  ops.fives[0].ids=['999'];
  assert.throws(()=>summarize(result,ops,registry),/unknown_five_map/);
});
test('aggregate coverage receipt is bound to the exact team subset and reports counts only',()=>{
  const {games,grids,registry,maps}=example();
  const groups=review(games,grids,registry);
  const focus=maps.slice(0,1),ops={fives:[{name:'example',ids:focus}]};
  const query=coverageQuery(maps,focus);
  assert.throws(()=>coverageQuery(maps,['7']),/unknown_focus/);
  const rows=[false,true].map(focus=>({focus,maps:1,roster:1,with_position_data:0,with_rate_data:1}));
  const receipt=()=>{
    const body=JSON.stringify({rowCount:2,rows,err:null});
    return {body,sha256:sha(body),query};
  };
  assert.deepEqual(availability(groups,ops,'example',receipt())[1],
    {group:'example',maps:1,roster:1,position:0,rate:1});
  assert.throws(()=>availability(groups,ops,'example',{...receipt(),query:'other'}),/unexpected_coverage_scope/);
  assert.throws(()=>availability(groups,ops,'example',receipt(),true),/unexpected_coverage_scope/);
  assert.match(coverageQuery(maps,focus,true),/count\(p.lane_role\)/);
  rows[1].with_position_data=2;
  assert.throws(()=>availability(groups,ops,'example',receipt()));
});
test('role diagnostic requires whole reviewed series, five players and consistent assignments',()=>{
  const group={league:'7',series:'8',maps:['1','2','3'],decision:'review_only',r4:true,aligned:true,reasons:[]};
  const groups=[group];
  const query=roleCheckQuery(groups,group.maps,'11');
  assert.doesNotMatch(query,/radiant_win|winner|score|duration/);
  assert.throws(()=>roleCheckQuery(groups,['1','2','4'],'11'));
  const report=(change={})=>{
    const body=JSON.stringify({err:null,rowCount:1,rows:[{maps:3,players:5,standard:3,usable:3,conflicting:0,...change}]});
    return checkRoles(groups,group.maps,'11',{query,body,sha256:sha(body)});
  };
  assert.equal(report().thresholdMet,true);
  assert.equal(report({usable:2}).thresholdMet,false);
  assert.equal(report({conflicting:1}).thresholdMet,false);
  assert.throws(()=>report({players:6}),/wrong_team/);
  group.decision='hold';
  assert.throws(()=>report(),/unreviewed_or_partial_series/);
});
test('partial inventories never combine into permission',()=>{
  const {games,grids,registry,maps}=example();
  registry.r4Maps=maps.slice(0,1);
  registry.listedMaps=maps.slice(1);
  registry.listedSeries=['8'];
  assert.deepEqual(review(games,grids,registry)[0].reasons,['no_full_inventory']);
  registry.r4Maps=maps;
  registry.r4Series=[];
  assert.equal(review(games,grids,registry)[0].decision,'hold');
});
test('a single protected sibling or monitor overlap holds all maps',()=>{
  const {games,grids,registry,maps}=example();
  for(const field of [{reservedMaps:[maps[1]]},{reservedSeries:['8']},{protectedLeagues:['7']},
    {claims:[{namespace:'map',id:maps[1]}]},{claims:[{namespace:'opendota_series',id:'8'}]}]){
    assert.equal(review(games,grids,{...registry,...field})[0].decision,'hold');
  }
  assert.equal(review(games,grids,registry,[maps[1]])[0].decision,'hold');
});
test('unrelated IDs, changed capture, duplicate map and wrong query are rejected',()=>{
  const {games,receipt}=example();
  assert.throws(()=>membershipQuery(['1;']));
  assert.throws(()=>members({...receipt,body:'{}',sha256:'bad'}),/source_changed/);
  assert.throws(()=>read(games,{...receipt,query:'unexpected'}),/unexpected_query/);
  assert.throws(()=>read([...games,games[0]],receipt),/invalid_membership/);
  assert.throws(()=>read(games.slice(1),receipt),/seed_changed/);
  games[1][2]='9';
  assert.throws(()=>read(games,receipt),/unrelated_member/);
});
test('cross-league collision, team mismatch and broken format are held',()=>{
  const {games,grids,registry}=example();
  for(const [field,value] of [[1,'9'],[4,2],[5,'17'],[7,0],[8,'excluded']]){
    const copy=structuredClone(games);
    copy[1][field]=value;
    assert(review(copy,grids,registry)[0].reasons.includes('metadata_conflict'));
  }
  assert(review(games.slice(0,1),grids,registry)[0].reasons.includes('format_count'));
  games[0][2]='0'; games[1][2]=null;
  assert.equal(review(games,grids,registry).filter(g=>g.reasons.includes('missing_series')).length,2);
});
test('Valve duplicate, extra sibling, ambiguous node and incomplete node fail closed',()=>{
  const {games,grids,registry,maps}=example();
  const [grid]=grids;
  const [entry]=grid.entries;
  for(const entries of [[entry,entry],[{...entry,maps:[...maps,'9']}],[{...entry,maps:[maps[0],maps[0]]}]]){
    assert(review(games,[{...grid,entries}],registry)[0].reasons.includes('valve_mismatch'));
  }
  grid.nodes=[{series:'8',maps,completed:false}];
  assert(review(games,grids,registry)[0].reasons.includes('node_unresolved'));
  grid.nodes[0].completed=true;
  assert.equal(review(games,grids,registry)[0].completed,true);
  grid.nodes.push(grid.nodes[0]);
  assert.equal(review(games,grids,registry)[0].decision,'hold');
});
