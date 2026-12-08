import assert from 'node:assert/strict';
import {test} from 'node:test';
import {replayWindows} from './audit-epl-bo3-coverage.mjs';
import {unbracketedSeries} from './dl30-playoff-bracket-binding.mjs';

const iso=s=>new Date(s*1000).toISOString();
const games=[{position:2,begin:iso(160),end:iso(190)},{position:1,begin:iso(110),end:iso(150)}];
const info={series_type:1,series_id:12,team_id_1:30,team_id_2:40,start_time:100,match_ids:[51,52]};
const first={match:'51',league:'7',begin:100,duration:25,radiant:'30',dire:'40'};
const second={match:'52',league:'7',begin:155,duration:30,radiant:'40',dire:'30'};
const check=(rows,infos=[info])=>replayWindows(games,unbracketedSeries(infos),{rows,fetchedAt:iso(200)},'7');

test('all played positions match with swapped sides and shuffled rows',()=>{
  assert.deepEqual(check([second,first]).mapIds,['51','52']);
});
test('a clock candidate needs unique evidence across the league for every map',()=>{
  assert.equal(check([first]).reason,'MAP_WINDOW_MISSING');
  assert.equal(check([first,second,{...first,match:'60',duration:null}]).reason,'LEAGUE_CLOCKS_UNVERIFIED');
  assert.equal(check([first,second,first]).reason,'LEAGUE_CLOCKS_UNVERIFIED');
  assert.equal(check([first,second,{...second,match:'60',radiant:'41',dire:'60'}]).reason,'AMBIGUOUS_MAP_WINDOW');
  assert.equal(check([first,{...second,dire:'80'}]).reason,'NATIVE_PAIR_CONFLICT');
  assert.equal(check([first,second],[{...info,match_ids:[51,53]}]).reason,'SERIES_MAP_LIST_CONFLICT');
  assert.equal(check([first,{...second,duration:100}]).reason,'NATIVE_WINDOW_UNVERIFIED');
});
