import {test} from 'node:test';
import assert from 'node:assert/strict';
import {findMapGroups,validMapList} from '../../tools/research/bo5-map-inventory.mjs';

const iso = seconds => new Date(seconds*1000).toISOString();
const maps = [1,2,3].map(i => ({match_id:String(i),series_id:'90',leagueid:'10',series_type:2,
  start_time:i*100,duration:50}));
const games = maps.map(m => ({beginAt:iso(m.start_time+5),endAt:iso(m.start_time+48),nativeId:null}));

test('matches every map of the BO5 in order and preserves ambiguity', () => {
  assert.deepEqual(findMapGroups(games,maps.toReversed(),'10',351000),[{id:'90',maps:['1','2','3']}]);
  const parallel = maps.map(m => ({...m,match_id:'8'+m.match_id,series_id:'91'}));
  assert.equal(findMapGroups(games,[...maps,...parallel],'10',351000).length,2);
});
test('requires the same format, league, direct IDs, complete group and strict completion cutoff', () => {
  for (const rows of [maps.slice(1),maps.map(m => ({...m,series_type:1})),maps.map(m => ({...m,leagueid:'11'})),
    [maps[0],maps[0],maps[2]]]) assert.deepEqual(findMapGroups(games,rows,'10',351000),[]);
  assert.deepEqual(findMapGroups(games,maps,'10',350000),[]);
  assert.deepEqual(findMapGroups([{...games[0],nativeId:'5'},...games.slice(1)],maps,'10',351000),[]);
  assert(!validMapList(['1',null,'3']));
});
