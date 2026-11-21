import assert from 'node:assert/strict';
import test from 'node:test';
import { syntheticJournal } from '../fixtures/bo3-direct-terminal.mjs';
import { assessSyntheticJournal } from '../../tools/research/bo3-direct-terminal.mjs';

test('primary is chosen by commit and numeric ID before inspecting winner or lineup', () => {
  const input = syntheticJournal(), result = assessSyntheticJournal(input);
  assert.deepEqual([result.denominator, result.primaryCount, result.coverage, result.allIssuedWithWinner], [8,2,0.25,4]);
  const [first, changed, standIn, unknown, late, short, missing, disputed] = result.played;
  assert.equal(first.journalId, '9007199254740992');
  assert.equal(changed.journalId, '12');
  assert.equal(changed.reason, 'FIRST_FIVES_CHANGED');
  assert.equal(standIn.laterChange, 'changed');
  assert.equal(unknown.reason, 'FIRST_FIVES_UNKNOWN');
  assert.equal(late.attempts[0].reason, 'NOT_BEFORE_FIRST_MAP');
  assert.equal(short.attempts[0].reason, 'FORECAST_UNAVAILABLE');
  assert.equal(missing.reason, 'NO_ATTEMPT');
  assert.equal(disputed.reason, 'WINNER_UNVERIFIED');
  assert.equal(result.allIssuedMetrics.n, 4);
  assert.equal(result.assessment.direct.ties, 1);
  assert.equal(result.assessment.direct.accuracyN, 1);
  assert.deepEqual(result.outside, ['9','10']);
  assert.equal(result.assessment.passed, false);
  input.inventory.reverse(); input.journal.reverse(); input.results.reverse();
  assert.deepEqual(assessSyntheticJournal(input), result);
});

test('unknown membership prevents terminal scores; an empty complete scope has zero rows and null coverage', () => {
  for (const change of [x => { x.inventoryComplete = false; }, x => x.inventory.shift(),
    x => { x.inventory[0].status = 'unknown'; }, x => { x.inventory[0].bestOf = null; }]) {
    const input = syntheticJournal(); change(input);
    const result = assessSyntheticJournal(input);
    assert.deepEqual([result.denominator, result.coverage, result.assessment, result.allIssuedMetrics], [null,null,null,null]);
  }
  const empty = assessSyntheticJournal({...syntheticJournal(), inventory: [], journal: [], results: []});
  assert.equal(empty.denominator, 0); assert.equal(empty.coverage, null);
  assert.equal(empty.assessment.direct.brier, null); assert.equal(empty.assessment.upper, null);
  assert(!empty.assessment.passed);
});

test('an earlier commit wins over a lower ID, a changed winner and a later matching revision', () => {
  const input = syntheticJournal();
  input.journal[0].committedUs = '999';
  const selected = () => assessSyntheticJournal(input).played[0];
  assert.equal(selected().journalId, '9007199254740993');
  assert.equal(selected().reason, 'FIRST_FIVES_CHANGED');
  input.results[0].verifiedWinnerId = '20';
  input.results[0].firstFives = input.journal[0].fives;
  assert.equal(selected().journalId, '9007199254740993');
  assert.equal(selected().reason, null);
});

test('schedule equality, absent witness or start, wrong binding and late cutoff exclude an attempt', () => {
  const cases = [
    [x => { x.journal[1].scheduledUs = x.journal[1].committedUs; }, 'NOT_BEFORE_SCHEDULE'],
    [x => { x.journal[1].committedUs = null; }, 'NO_COMMIT_WITNESS'],
    [x => { x.journal[1].cutoffUs = '1001'; }, 'CUTOFF_AFTER_ISSUE'],
    [x => { x.journal[1].editionId = '102'; }, 'BINDING_MISMATCH'],
    [x => { x.results[0].actualStartUs = null; }, 'FIRST_START_UNKNOWN']
  ];
  for (const [change, reason] of cases) {
    const input = syntheticJournal(); change(input);
    const {played} = assessSyntheticJournal(input);
    assert.equal(played[0].attempts[0].reason, reason);
    assert.notEqual(played[0].journalId, '9007199254740992');
  }
});

test('both paired bounds match the exact two-series bootstrap distribution', () => {
  const {assessment} = assessSyntheticJournal(syntheticJournal());
  // Two draws with replacement: the larger single-series difference occurs with
  // probability >= 1/4. Hence it is the exact 95th percentile for this fixture.
  const p = 1 / (1 + 10 ** (-80 / 400));
  const iid = 3*p*p - 2*p*p*p;
  const close = (a,b) => assert(Math.abs(a-b) < 1e-12);
  close(assessment.upper.constantBrier, 0); close(assessment.upper.constantLogLoss, 0);
  close(assessment.upper.iidBrier, (1-p)**2 - (1-iid)**2);
  close(assessment.upper.iidLogLoss, Math.log(iid / p));
  close(assessment.upper.ece, 0.5);
  assert(!assessment.checks.againstConstant && !assessment.checks.againstIid);
});

test('exact count and coverage boundaries use two editions represented by eligible rows', () => {
  const source = syntheticJournal();
  const input = {...source, inventory: [], results: [], journal: []};
  for (let i = 0; i < 125; i++) {
    const seriesId = String(i+1), editionId = i % 2 ? '101' : '102';
    input.inventory.push({...source.inventory[0], seriesId, editionId});
    if (i >= 100) continue;
    input.results.push({...source.results[0], seriesId});
    input.journal.push({...source.journal[1], seriesId, editionId, id: seriesId,
      eloDifference: 1600, direct: 1/(1+1e-4)});
  }
  const result = assessSyntheticJournal(input);
  assert.deepEqual(result.assessment.halves.map(h => h.n), [50,50]);
  assert.equal(result.coverage, 0.8); assert(result.assessment.passed);
  assert(result.syntheticOnly && !result.deployable && !result.registered);
  const oneEdition = structuredClone(input);
  for (const row of [...oneEdition.journal, ...oneEdition.inventory]) row.editionId = '101';
  assert.equal(assessSyntheticJournal(oneEdition).assessment.checks.editions, false);
  input.journal.pop();
  const below = assessSyntheticJournal(input);
  assert(!below.assessment.checks.coverage && !below.assessment.checks.sample && !below.assessment.checks.stability);
});

test('conflicting IDs, altered probability and invalid first-map accounts fail closed', () => {
  for (const change of [x => x.inventory.push(x.inventory[0]), x => x.results.push(x.results[0]),
    x => x.journal.push(x.journal[0]), x => { x.journal[0].direct = 0.1; },
    x => { x.results[0].firstFives.a[0] = x.results[0].firstFives.b[0]; },
    x => { x.journal[1].fives = null; }, x => { x.results[0].verifiedWinnerId = '999'; }]) {
    const input = syntheticJournal(); change(input);
    assert.throws(() => assessSyntheticJournal(input));
  }
});
