import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const raw = await readFile(new URL('../../docs/evidence/s3-09-four-edition-bo3-registration.json', import.meta.url));
const registration = JSON.parse(raw);

test('registration pins one label-blind assessment and the entire four-edition denominator', () => {
  assert.equal(createHash('sha256').update(raw).digest('hex'), '040a8de57c9fb4b5a7c0de5c208af4c18b358bf822cf33f4221ded6f171e4bbe');
  assert.equal(registration.assessment.attempts, 1);
  assert.equal(registration.targetLabelsOpened, 0);
  assert.equal(registration.prospective, false);
  assert.equal(registration.activationAllowed, false);
  const rows = registration.rows;
  assert.equal(rows.length, 130);
  assert.equal(new Set(rows.map(r => r.seriesId)).size, 130);
  const maps = rows.flatMap(r => r.mapIds);
  assert.equal(new Set(maps).size, maps.length);
  const selected = rows.filter(r => r.included);
  assert.equal(selected.flatMap(r => r.mapIds).length, 251);
  for (const [edition, total, count] of [['18324',57,49], ['18920',46,34], ['18375',17,13], ['17419',10,8]]) {
    assert.equal(rows.filter(r => r.edition === edition).length, total);
    assert.equal(selected.filter(r => r.edition === edition).length, count);
  }
  for (const row of rows) {
    assert(!Object.hasOwn(row, 'teamAWon') && !Object.hasOwn(row, 'winner'));
    assert.equal(Object.hasOwn(row, 'probabilities'), row.included);
    if (!row.included) assert.deepEqual(row.reasons, ['PRIOR_ARCHIVE_OR_DATABASE_EXPOSURE']);
  }
});

test('each midpoint probability uses the frozen teams, first-map cutoff and ten distinct players', () => {
  const selected = registration.rows.filter(r => r.included);
  const teams = new Map(registration.teamRegistry.teams.map(r => [r.providerId, r.canonicalId]));
  assert(selected.some(r => r.probabilities.map !== r.probabilities.previousBo3));
  for (const row of selected) {
    assert.equal(teams.get(row.teamAId), row.teamACanonicalId);
    assert.equal(teams.get(row.teamBId), row.teamBCanonicalId);
    assert(BigInt(row.teamACanonicalId) < BigInt(row.teamBCanonicalId));
    assert.equal(row.scenario.targetMatchId, row.mapIds[0]);
    assert.equal(BigInt(row.scenario.cutoffAtUs), BigInt(Date.parse(row.cutoffAt)) * 1000n);
    assert.equal(row.scenario.lineup.basis, 'actual_lineup_reconstructed');
    assert.equal(row.scenario.teamA.length, 5);
    assert.equal(row.scenario.teamB.length, 5);
    const players = [...row.scenario.teamA, ...row.scenario.teamB];
    for (const key of ['accountId','playerId']) assert.equal(new Set(players.map(p => p[key])).size, 10);
    const { candidate, map, previousBo3 } = row.probabilities;
    assert(Math.abs(previousBo3 - map * map * (3 - 2 * map)) < 1e-12);
    assert.equal(candidate, (map + previousBo3) / 2);
  }
});
