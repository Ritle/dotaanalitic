import test from 'node:test';
import assert from 'node:assert/strict';
import {practiceAtStart} from './bo3-patch-practice.mjs';

const slots = [0,1,2,3,4,128,129,130,131,132].map((slot,i) => [slot, String(i+1)]);
const first = {id:'30', series:'5', start:100, end:110, slots, versionId:179};
const teams = [slots.slice(5), slots.slice(0,5)].map(side => side.map(([,id]) => id));
const prior = {...first, id:'1', series:'1', start:80, end:99};

test('only earlier completed maps of the same version count, including former teammates', () => {
  const partial = {...prior, slots:slots.map(([slot,id]) => [slot, id === '6' ? '42' : id])};
  const history = [partial, {...prior, id:'2', end:100}, {...prior, id:'3', versionId:178},
    {...prior, id:'4', series:first.series}, {...prior, id:'6', versionId:null}, first];
  const [a,b] = practiceAtStart(first, history, teams);
  assert.deepEqual(a.map(p => p.maps), [0,1,1,1,1]);
  assert.deepEqual(b.map(p => p.maps), [1,1,1,1,1]);
});

test('duplicate maps and incomplete or duplicate player identities fail', () => {
  assert.throws(() => practiceAtStart(first, [prior, prior], teams), /duplicate history/);
  assert.throws(() => practiceAtStart(first, [{...prior, slots:slots.slice(1)}], teams), /slots/);
  assert.throws(() => practiceAtStart(first, [{...prior, slots:slots.map(([s]) => [s,'1'])}], teams), /duplicated account/);
  const mixed = teams.map(side => [...side]);
  [mixed[0][0],mixed[1][0]] = [mixed[1][0],mixed[0][0]];
  assert.throws(() => practiceAtStart(first, [], mixed), /first-map lineups/);
});
