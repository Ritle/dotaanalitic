import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

const file = path => readFile(new URL('../../' + path, import.meta.url));
const read = async path => JSON.parse(await file(path));
const evidencePath = 'docs/evidence/s3-09-roster-remaining-map-review.json';
const proof = await read(evidencePath);
const planPath = n => `tools/research/bo3-direct-esl-registration-plan-r${n}.json`;
const previousPlan = await read(planPath(8));
const priorPath = previousPlan.exposure.inventory.path;
const prior = await read(priorPath);

test('all remaining roster maps reconcile with their date, league and team, including a missing series ID', async () => {
  for (const [path, hash] of Object.entries(proof.sources)) assert.equal(sha(await file(path)), hash);
  const roster = await read('docs/evidence/s3-09-dl30-lineup-candidates.json');
  const expected = new Set();
  const groups = proof.groups;
  const sample = groups.flatMap(g => g.maps.filter(m => m.sample));
  for (const team of roster.teams) {
    for (const m of team.sample.filter(m => !prior.mapIds.includes(m.id))) {
      expected.add(m.id);
      const group = groups.find(g => g.maps.some(row => row.id === m.id));
      assert.equal(group.leagueId, m.leagueId);
      const linked = group.maps.find(row => row.id === m.id);
      assert.equal(linked.start, m.start);
      assert(linked.teamIds.includes(team.teamId));
    }
  }
  assert.equal(expected.size, 13);
  assert.deepEqual(sample.map(m => m.id).sort(), [...expected].sort());
  assert.deepEqual(groups.filter(g => g.seriesId === null).flatMap(g => g.maps.map(m => m.id)), ['9099951595']);
  assert.equal(groups.filter(g => g.priorSeriesOutcome === 'unresolved').flatMap(g => g.maps.filter(m => m.sample)).length, 10);
});

test('only the whole previously exposed final and its two provider keys enter r12', async () => {
  const exposed = proof.groups.filter(g => g.priorSeriesOutcome === 'observed');
  assert.equal(exposed.length, 1);
  const [group] = exposed;
  const panda = proof.pandaScore;
  const valve = proof.valveReplay;
  const receipts = await read('docs/evidence/s3-09-dl30-history-import.json');
  assert.deepEqual(valve.prior, receipts.sources.valve.find(r => r.leagueId === group.leagueId));
  assert.equal(valve.digest, valve.prior.sha256);
  assert.equal(valve.matchedSeries.length, 1);
  assert.equal(valve.matchedSeries[0].seriesId, group.seriesId);
  assert.deepEqual(valve.matchedSeries[0].mapIds, group.maps.map(m => m.id));
  assert.deepEqual(proof.priorSeriesObservation.teams, panda.teams);
  assert(proof.priorSeriesObservation.observedAt < prior.capturedAt);
  assert.equal(panda.bestOf, group.bestOf);
  assert.equal(panda.bestOf, 5);
  assert.equal(panda.hasSeriesOutcome, true);
  assert.equal(panda.games.length, 4);
  assert.equal(group.maps.length, panda.games.length);
  for (const [i, game] of panda.games.entries()) {
    assert.equal(game.position, i + 1);
    assert.equal(game.duration, group.maps[i].duration);
    assert.equal(game.start.slice(0, 10), proof.priorSeriesObservation.day);
    assert.equal(game.start.slice(0, 10), group.maps[i].start.slice(0, 10));
  }
  const plan = await read(planPath(9));
  const ref = plan.exposure.inventory;
  assert.deepEqual(plan, {...previousPlan, preparedAt: proof.capturedAt, exposure: {inventory: ref}});
  assert.equal(sha(await file(ref.path)), ref.sha256);
  const ledger = await read(ref.path);
  assert.deepEqual(ledger.sources, {[priorPath]: sha(await file(priorPath)), [evidencePath]: sha(await file(evidencePath))});
  assert.deepEqual(ledger.mapIds, [...new Set([...prior.mapIds, ...group.maps.map(m => m.id)])].sort());
  const keys = [JSON.stringify(['opendota', group.seriesId]), JSON.stringify(['pandascore', panda.id])];
  assert.deepEqual(ledger.seriesKeys, [...new Set([...prior.seriesKeys, ...keys])].sort());
  assert.deepEqual(ledger.added, {maps: 4, openDotaSeries: 1, pandaScoreSeries: 1});
  assert.deepEqual(ledger.summary, {maps: ledger.mapIds.length,
    openDotaSeries: ledger.seriesKeys.filter(k => JSON.parse(k)[0] === 'opendota').length,
    pandaScoreSeries: ledger.seriesKeys.filter(k => JSON.parse(k)[0] === 'pandascore').length});
  assert.equal(ledger.completeGlobalInventory, false);
  assert.equal(ledger.registrationAllowed, false);
});
