import assert from 'node:assert/strict';
import test from 'node:test';
import {assessHistorySeries} from '../../tools/research/audit-kuala-qualifier-history-metadata.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132].map((player_slot,i)=>({player_slot,account_id:String(i+90)}));
const rows=['51','52','53'].map((match_id,i)=>({match_id,series_id:'41',leagueid:'31',series_type:1,tier:'premium',
  start_time:100+i*10,duration:7,radiant_team_id:'21',dire_team_id:'22',slots}));
const teamIds=['21','22'], mapIds=rows.map(r=>r.match_id);
const payload={leagueId:'31',seriesId:'41',account:'99',rows,cutoff:128,targetLeagues:new Set(),
  record:{seriesId:'41',type:1,teamIds,mapIds,startedAt:100},
  node:{seriesId:'41',nodeId:'11',started:true,complete:true,teamIds,mapIds},
  exclusions:{}};

test('a complete BO3 counts each verified numeric appearance, including additional siblings', ()=>{
  const result=assessHistorySeries(payload);
  assert.equal(result.bestOf,3);
  assert.equal(result.countableEarlierParticipationMaps,3);
  assert.equal(result.completedAt,127);
  assert.deepEqual(result.reasons,[]);
});

test('the last map must end strictly before the target cutoff', ()=>{
  const result=assessHistorySeries({...payload,cutoff:127});
  assert.equal(result.countableEarlierParticipationMaps,0);
  assert.deepEqual(result.reasons,['whole_series_not_strictly_earlier']);
});

test('any holdout sibling excludes the whole series even without participation on that sibling', ()=>{
  const missingPlayer=slots.map((p,i)=>i===9?{...p,account_id:'119'}:p);
  const candidates=[...rows.slice(0,2),{...rows[2],slots:missingPlayer}];
  const exclusions={registry:{mapIds:new Set(['53']),openDotaSeriesIds:new Set()}};
  const result=assessHistorySeries({...payload,rows:candidates,exclusions});
  assert.equal(result.countableEarlierParticipationMaps,0);
  assert.deepEqual(result.hits,{registry:{series:false,maps:['53']}});
});

test('target edition remains excluded regardless of early clock or inventory absence', ()=>{
  const result=assessHistorySeries({...payload,targetLeagues:new Set(['31'])});
  assert.equal(result.countableEarlierParticipationMaps,0);
  assert.deepEqual(result.reasons,['target_edition']);
});

test('partial, inconsistent or unfinished native data is not a full prior series', ()=>{
  assert.throws(()=>assessHistorySeries({...payload,rows:rows.slice(0,2)}),/catalogue maps differ/);
  assert.throws(()=>assessHistorySeries({...payload,node:{...payload.node,complete:false}}),/node not completed/);
  const invalidSlots=[...rows.slice(0,2),{...rows[2],slots:slots.slice(0,9)}];
  assert.throws(()=>assessHistorySeries({...payload,rows:invalidSlots}),/unverified numeric slots/);
});

test('a completed four-map BO5 is counted as a single prior series with four map appearances', ()=>{
  const more=[...rows,{...rows[2],match_id:'54',start_time:130}].map(r=>({...r,series_type:2}));
  const mapIds=more.map(r=>r.match_id);
  const result=assessHistorySeries({...payload,rows:more,cutoff:138,
    node:{...payload.node,mapIds},record:{...payload.record,type:2,mapIds}});
  assert.equal(result.bestOf,5);
  assert.equal(result.countableEarlierParticipationMaps,4);
});
