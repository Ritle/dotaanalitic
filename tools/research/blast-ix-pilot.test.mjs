import assert from 'node:assert/strict';
import test from 'node:test';
import {fixtures, scenarioFor} from './blast-ix-pilot.mjs';

const at = '2026-11-22T10:00:00.000Z';
const match = {id:1,tournament_id:1,serie_id:11187,league_id:5319,status:'not_started',
  number_of_games:3,scheduled_at:'2026-11-22T14:00:00Z',opponents:[]};

test('scope keeps unassigned future BO3 and excludes the boundary and BO5', () => {
  const rows = fixtures([match,{...match,id:2,number_of_games:5},{...match,id:3,scheduled_at:at}],at,['1']);
  assert.deepEqual(rows.map(r => r.matchId),['1']);
  assert.equal(scenarioFor(rows[0],new Map(),at).reason,'OPPONENTS_PENDING');
  assert.throws(() => fixtures([match,match],at,['1']));
  assert.throws(() => fixtures([{...match,serie_id:2}],at,['1']));
});

test('fives follow canonical team ID and reject one account shared across teams', () => {
  const five = (team,base) => Array.from({length:5},(_,i) => ({
    provider:team,team,template:team,revision:1,player:String(base+i),account:String(base+i),
    selected:new Date('2026-11-21T12:00:00Z')
  }));
  const groups = new Map([['9',five('9',10)],['12',five('12',20)]]);
  const fixture = {teams:[{id:'12'},{id:'9'}]};
  assert.equal(scenarioFor(fixture,groups,at).scenario.teamA[0].playerId,'10');
  groups.get('12')[0].account = '10';
  assert.equal(scenarioFor(fixture,groups,at).reason,'NON_DISTINCT_LINEUPS');
  groups.delete('12');
  assert.equal(scenarioFor(fixture,groups,at).reason,'TEAM_BINDING_MISSING');
});
