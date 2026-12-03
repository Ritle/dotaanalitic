import assert from 'node:assert/strict';
import test from 'node:test';
import {projectClock} from './capture-dl30-round2-starts.mjs';

const fetched = '2026-12-03T11:30:00Z';
const game = {id:21,match_id:1,position:1,status:'running',begin_at:'2026-12-03T10:56:00Z'};
const match = {id:1,tournament_id:22545,serie_id:11243,number_of_games:3,
  scheduled_at:'2026-12-03T11:00:00Z',opponents:[1,2].map(id=>({opponent:{id}})),games:[game]};

test('only a played first game supplies a clock',()=>{
  assert.equal(projectClock(match,fetched).firstMapAt,game.begin_at);
  for (const variant of [{games:[]},{games:[{...game,position:2}]},{forfeit:true},
    {games:[{...game,status:'not_started'}]},{games:[{...game,forfeit:true}]},{games:[{...game,begin_at:null}]}]) {
    assert.equal(projectClock({...match,...variant},fetched).firstMapAt,null);
  }
});

test('rejects ambiguous membership, mismatched meeting and impossible clock',()=>{
  for (const games of [[game,game],[{...game,match_id:2}],[{...game,begin_at:'2026-12-04T00:00:00Z'}]]) {
    assert.throws(()=>projectClock({...match,games},fetched));
  }
});
