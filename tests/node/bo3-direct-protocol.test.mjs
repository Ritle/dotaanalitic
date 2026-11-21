import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { rehearsalInput } from '../fixtures/series-forecast-rehearsal.mjs';
import { replayDirectProbe } from '../../tools/research/bo3-direct-protocol-replay.mjs';

const preparedAt = '2026-11-21T00:00:00.000000Z';

test('fixed pre-start inputs reproduce the direct score and both comparators on the same series', async () => {
  const input = rehearsalInput();
  const saved = JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-direct-protocol-replay.json', import.meta.url)));
  const result = await replayDirectProbe(input, preparedAt);
  assert.deepEqual(result, saved.probes.ready);
  const p = 1 / (1 + 10 ** (-result.eloDifference / 400));
  assert.equal(result.direct, p);
  assert.equal(result.iidBo3, p * p * (3 - 2 * p));
  assert.notEqual(result.direct, result.iidBo3);
  assert.equal(result.constant, 0.5);
  assert.equal(result.issued, false);
  [input.scenario.teamA, input.scenario.teamB] = [input.scenario.teamB, input.scenario.teamA];
  const swapped = await replayDirectProbe(input, preparedAt);
  assert(Math.abs(swapped.direct + result.direct - 1) < 1e-15);
  assert.notEqual(swapped.featureSha256, result.featureSha256);
});

test('four earlier maps or a missing identity leave all research scores unavailable', async () => {
  for (const change of [x => x.history.maps.splice(4), x => x.history.identities.pop()]) {
    const input = rehearsalInput();
    change(input);
    const result = await replayDirectProbe(input, preparedAt);
    assert.equal(result.status, 'unavailable');
    assert(result.reasons.length);
    assert.deepEqual([result.direct, result.iidBo3, result.constant], [null, null, null]);
  }
});

test('duplicate players, hindsight lineups, target maps and a decision at start are rejected', async () => {
  for (const change of [
    x => { x.scenario.teamB[0] = x.scenario.teamA[0]; },
    x => { x.scenario.lineup.basis = 'actual_lineup_reconstructed'; },
    x => { x.history.maps[0].seriesKey = JSON.stringify([x.target.provider, x.target.seriesId]); },
    x => { x.target.scheduledAt = '2026-11-21T00:00:00.000Z'; }
  ]) {
    const input = rehearsalInput();
    change(input);
    await assert.rejects(replayDirectProbe(input, preparedAt));
  }
});
