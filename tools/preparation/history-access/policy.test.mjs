import test from 'node:test';
import assert from 'node:assert/strict';
import {sha} from '../../research/research-inputs.mjs';
import {decide} from './policy.mjs';
import {fixture} from './fixtures.mjs';
test('ordinary series admits every observed sibling, including swapped sides',()=>{
 const r=decide(fixture());assert.equal(r.status,'ready');
 assert.deepEqual(r.mapIds,['9001','9002']);assert.deepEqual(r.seriesIds,['501']);
});
test('a protected sibling, series or league holds the entire group',()=>{
 for(const [field,value] of [['protectedMaps','9002'],['protectedSeries','501'],['protectedLeagues','2']]){
  const f=fixture();f.policy[field]=[value];const r=decide(f);
  assert.equal(r.mapIds.length,0);assert(r.reasons[field]>0);
 }
});
test('missing registry is not an empty registry; incomplete and expired policies hold',()=>{
 const f=fixture();f.claimsInstalled=false;assert.equal(decide(f).status,'blocked');
 f.claimsInstalled=true;f.policy.coverageComplete=false;assert.equal(decide(f).status,'blocked');
 f.policy.coverageComplete=true;f.now=f.policy.expiresAt;assert.equal(decide(f).status,'blocked');
});
test('live claims override an otherwise clear policy; unresolved meetings hold all',()=>{
 for(const [namespace,id] of [['map','9002'],['opendota_series','501'],['pandascore_meeting','7001']]){
  const f=fixture();f.claims=[{namespace,id}];assert.equal(decide(f).mapIds.length,0);
 }
});
test('a reservation outside observed membership cannot silently lose its unbound siblings',()=>{
 const f=fixture();f.claims=[{namespace:'map',id:'9999'}];
 assert.equal(decide(f).reasons.map_reservation_requires_binding,1);
 f.claims=[];f.policy.protectedMaps=['9999'];
 assert.equal(decide(f).reasons.map_reservation_requires_binding,1);
});
test('unbound time window holds across a day boundary and can be league-scoped',()=>{
 const f=fixture();f.policy.protectedWindows=[{from:'2026-12-25T00:00:00.000Z',until:null,leagueIds:[]}];
 assert.equal(decide(f).mapIds.length,0);
 f.policy.protectedWindows[0].leagueIds=['3'];assert.equal(decide(f).mapIds.length,2);
});
test('future or stale metadata, changed bytes/query and results in metadata are rejected',()=>{
 const f=fixture();f.now='2026-12-26T23:00:00.000Z';f.policy.expiresAt='2026-12-27T00:00:00.000Z';
 assert.equal(decide(f).status,'blocked');
 const future=fixture();future.metadata.fetchedAt='2026-12-26T17:00:01.000Z';assert.equal(decide(future).status,'blocked');
 for(const edit of [m=>m.body+=' ',m=>m.query+=' LIMIT 1',m=>{const b=JSON.parse(m.body);b.rows[0].radiant_win=true;m.body=JSON.stringify(b);m.sha256=sha(m.body);}]){
  const bad=fixture();edit(bad.metadata);assert.throws(()=>decide(bad));
 }
});
test('missing series, conflicting sibling metadata and duplicate maps never admit',()=>{
 for(const [edit,reject] of [[g=>{g.splice(1);g[0][2]=null;},false],[g=>g[1][1]='3',false],[g=>g.push(g[0]),true]]){
  const f=fixture(),body=JSON.parse(f.metadata.body);edit(body.rows[0].games);body.rows[0].n=body.rows[0].games.length;
  f.metadata.body=JSON.stringify(body);f.metadata.sha256=sha(f.metadata.body);
  if(reject)assert.throws(()=>decide(f));else assert.equal(decide(f).mapIds.length,0);
 }
});
