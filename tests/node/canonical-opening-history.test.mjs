import test from 'node:test';
import assert from 'node:assert/strict';
import {additionalSearches, screenCanonicalMeeting} from '../../tools/research/canonical-opening-history.mjs';

const members = Array.from({length:10}, (_,i) => ({account:String(i+1)}));
const meeting = {meetingId:'100', seriesId:'50', start:1000, members};
const owners = new Map(members.map(p => [p.account,p.account]));
owners.set('11', '1');
const byPlayer = Map.groupBy([...owners.keys()], a => owners.get(a));
const map = (id, accounts) => ({match_id:id, slots:accounts.map(account_id => ({account_id}))});
const others = members.slice(1).map(p => p.account);
const past = {completedAt:999, maps:['1','1','11','11','11'].map((a,i) => map(String(i+20), [a,...others]))};
const run = (m, groups) => screenCanonicalMeeting(m, groups, owners, byPlayer);

test('two and three earlier maps across verified Steam32s satisfy the five-map minimum', () => {
  const r = run(meeting,[past]);
  assert(r.qualified);
  assert.deepEqual(r.members[0].mapsByAccount, {'1':['20','21'], '11':['22','23','24']});
  assert.equal(r.members[0].maps, 5);
  assert.equal(run(meeting,[past,past]).members[0].maps, 5);
});

test('rejects the exact cutoff, unlinked slots and simultaneous accounts of the same player', () => {
  const r = run(meeting,[{...past, maps:past.maps.slice(0,4)}, {completedAt:999,
    maps:[map('70',['1','11']),map('71',['77'])]}, {completedAt:1000,maps:[map('72',['11'])]}]);
  assert.equal(r.members[0].maps, 4);
  assert.deepEqual(r.members[0].ambiguousMaps, ['70']);
  assert(!r.qualified);
  assert(!run({...meeting, members:[...members.slice(0,-1),{account:'11'}]}, [past]).qualified);
  assert(!run({...meeting, members:[...members.slice(0,-1),{account:'77'}]}, [past]).qualified);
});

test('searches missing alternate accounts even when they never start a target series', () => {
  const later = {...meeting,start:1200,members:[{account:'11'}]};
  assert.deepEqual(additionalSearches([meeting],owners,byPlayer), [['11',meeting]]);
  assert.deepEqual(additionalSearches([later,meeting],owners,byPlayer), [['11',meeting]]);
});
