import test from 'node:test';
import assert from 'node:assert/strict';
import {possibleSides} from '../../tools/research/bo3-finalist-disclosure.mjs';

// Two opening matches lead to upper and lower finals, then the grand final.
const nodes = [
  {id:1,parents:[],win:3,loss:4,seeds:[11,12]},
  {id:2,parents:[],win:3,loss:4,seeds:[13,14]},
  {id:3,parents:[1,2],win:6,loss:5},
  {id:4,parents:[1,2],win:5,loss:0},
  {id:5,parents:[3,4],win:6,loss:0},
  {id:6,parents:[3,5],win:0,loss:0}
];
const targets = [{id:1,teams:[11,12]}, {id:3,teams:[11,13]}, {id:5,teams:[14,13]}];
const routes = [{id:3,teams:[11,13],winner:11},{id:5,teams:[13,14],winner:13}];
test('unordered finalists leave an upper final ambiguous and force a lower final', () => {
  const rows = possibleSides(nodes,6,[11,13],targets,routes);
  assert.deepEqual(rows,[{pair:2,feeders:1},{pair:2,feeders:1},{pair:1,feeders:1}]);
});
test('each target is checked separately and neither team nor storage order changes the answer', () => {
  const first = possibleSides(nodes,6,[11,13],targets,routes);
  for (const [i,t] of targets.entries()) {
    assert.deepEqual(possibleSides([...nodes].reverse(),6,[13,11],
      [{...t,teams:[...t.teams].reverse()}],routes),[first[i]]);
  }
});
test('invalid edges and impossible finalist evidence fail closed', () => {
  assert.throws(() => possibleSides(nodes.map(n => n.id===2?{...n,win:5}:n),6,[11,13],targets,routes));
  assert.throws(() => possibleSides(nodes,6,[11,12],targets,routes));
});
