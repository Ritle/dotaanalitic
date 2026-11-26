import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {bindSeries,projectGrid} from '../../tools/research/review-bo3-remaining-metadata.mjs';

const local=['111','112'];
const node={nodeId:'10',seriesId:'100',started:true,completed:true,type:2,maps:local};
const info={seriesId:'100',type:1,maps:[...local].reverse()};
test('exact native map sets bind the two namespaces even when the source order differs',()=>{
  assert.deepEqual(bindSeries(local,{nodes:[node],infos:[info]}).issues,[]);
});
test('an extra sibling remains visible to the exposure check; duplicate, missing and ambiguous evidence fails closed',()=>{
  const wider=bindSeries(local,{nodes:[node],infos:[{...info,maps:[...local,'113']}]});
  assert.deepEqual(wider.nativeMaps,[...local,'113']);
  assert.deepEqual(wider.issues,['map_membership_disagreement']);
  for(const grid of [{nodes:[{...node,maps:['111','111']}],infos:[info]},{nodes:[],infos:[info]},
    {nodes:[node,node],infos:[info]},{nodes:[node],infos:[]},{nodes:[{...node,completed:false}],infos:[info]},
    {nodes:[node],infos:[{...info,seriesId:'101'}]},{nodes:[node],infos:[{...info,type:2}]}]) {
    assert(bindSeries(local,grid).issues.length>0);
  }
});
test('only the allowlisted Valve fields are projected from nested nodes',()=>{
  const forbid=()=>{throw Error('outcome field accessed');};
  const n={node_id:10,series_id:100,node_type:2,has_started:true,is_completed:true,
    get team_1_wins(){return forbid();},matches:local.map(match_id=>({match_id,get winning_team_id(){return forbid();}}))};
  const raw={info:{league_id:1},series_infos:[{series_id:100,series_type:1,match_ids:local}],
    node_groups:[{nodes:[],node_groups:[{nodes:[n],node_groups:[]}]}]};
  assert.deepEqual(projectGrid(raw,'1'),{nodes:[node],infos:[{...info,maps:local}]});
});
test('published totals can be replayed from the projected evidence without retrieving match results',async()=>{
  const report=JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-remaining-membership.json',import.meta.url)));
  const rows=report.editions.flatMap(e=>e.rows);
  assert.equal(new Set(rows.map(r=>r.seriesId)).size,13);
  for(const r of rows){
    const replay=bindSeries(r.openDotaMaps,r);
    assert.deepEqual(replay.issues,r.issues);
    assert.deepEqual(replay.nativeMaps,r.nativeMaps);
  }
  assert.deepEqual(report.summary,{screened:rows.length,exactMembership:rows.filter(r=>!r.issues.length).length,
    exposed:rows.filter(r=>r.exposureHits.length).length,
    exactWithoutCheckedExposure:rows.filter(r=>!r.issues.length&&!r.exposureHits.length).length});
  assert.equal(report.registrationAllowed,false);
});
