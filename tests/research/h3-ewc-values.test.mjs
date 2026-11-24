import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fields} from '../../tools/research/review-h3-ewc-values.mjs';

test('hero defaults, top-level overrides and ability bonuses have separate paths', () => {
  const text = '"DOTAHeroes" { base { MovementSpeed 300 } // source comment\n' +
    'alchemist { MovementSpeed "290" AbilityValues { MovementSpeed "50" } } }';
  const actual = fields(text, 'DOTAHeroes', path => path.length === 2 && path[1] === 'MovementSpeed');
  assert.deepEqual([...actual], [['base/MovementSpeed', '300'], ['alchemist/MovementSpeed', '290']]);
  assert.equal(actual.has('alchemist/AttackRange'), false);
});

test('nested scalar and its display type can be distinguished after a file-format change', () => {
  const value = fields('DOTAAbilities { stun { duration { value 5 display_type "kDuration" } } }',
    'DOTAAbilities', () => true);
  assert.equal(value.get('stun/duration/value'), '5');
  assert.equal(value.get('stun/duration/display_type'), 'kDuration');
});

test('wrong root, ambiguous selected values and truncated objects fail verification', () => {
  for (const text of ['DOTAAbilities {}', 'DOTAHeroes { a 1 a 2 }', 'DOTAHeroes { a { x 1 }']) {
    assert.throws(() => fields(text, 'DOTAHeroes', () => true));
  }
});
