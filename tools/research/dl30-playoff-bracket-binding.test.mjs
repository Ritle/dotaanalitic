import assert from 'node:assert/strict';
import {test} from 'node:test';
import {discoverPlayoffNode,discoverUnbracketedSeries,unbracketedSeries} from './dl30-playoff-bracket-binding.mjs';

test('a rematch with an unknown clock blocks discovery; touching intervals are disjoint',()=>{
  const sides=['134536','128329'];
  const game={position:1,begin_at:'2024-12-09T10:00:00Z',end_at:'2024-12-09T10:40:00Z'};
  const node={teams:['8261500','10182357'],start:game.begin_at,seriesId:'71',complete:true,matches:[{duration:2400}]};
  const other={...node,seriesId:'72',complete:false,start:null};
  const choose=(...nodes)=>discoverPlayoffNode({nodes},sides,game);
  assert.equal(choose(other,node).reason,'AMBIGUOUS_SERIES');
  assert.deepEqual(choose({...other,start:game.end_at},node),{node});
  assert.deepEqual(choose(node,{...other,start:'2024-12-09T09:20:00Z'}),{node});
  assert.equal(choose(node,{...node,start:game.end_at}).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
});

test('opening discovery requires evidence for competing series and a unique native interval',()=>{
  const iso=seconds=>new Date(seconds*1000).toISOString();
  const teams=['4','5'],game={position:1,begin_at:iso(115),end_at:iso(140)};
  const series={series_type:1,series_id:7,team_id_1:4,team_id_2:5,start_time:100,match_ids:[11,12]};
  const earlier={...series,series_id:6,start_time:75,match_ids:[9,10]};
  const first={match:'11',series:'7',type:1,league:'3',begin:100,duration:25,radiant:'4',dire:'5'};
  const prior={...first,match:'9',series:'6',begin:75,duration:40};
  const pick=(infos,rows)=>discoverUnbracketedSeries(unbracketedSeries(infos),teams,game,{rows,fetchedAt:iso(200)},'3');
  assert.equal(pick([earlier,series],[prior,first]).node.seriesId,'7');
  assert.equal(pick([{...series,match_ids:[]}],[]).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
  assert.equal(pick([earlier,series],[first]).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
  assert.equal(pick([{...earlier,match_ids:[]},series],[first]).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
  assert.equal(pick([series],[{...first,series:'8'}]).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
  assert.equal(pick([series],[first,first]).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
  assert.equal(pick([earlier,series],[{...prior,duration:41},first]).reason,'AMBIGUOUS_SERIES');
  assert.equal(pick([series],[first,{...first,match:'12',begin:130}]).reason,'AMBIGUOUS_SERIES');
  assert.equal(pick([series,{...earlier,match_ids:[9,12]}],[prior,first]).reason,'NATIVE_MEMBERSHIP_UNVERIFIED');
});
