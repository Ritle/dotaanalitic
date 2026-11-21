import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createDatabase } from '../../packages/db/dist/index.js';
import { bindBo3Lineups, readBo3Replay } from '../../tools/research/bo3-schedule-binding.mjs';

test('BO3 admission at the archived Essence cutoff', { skip: process.env.BO3_ARCHIVE_REPLAY !== '1' }, async t => {
  const { input: { local } } = JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-essence-prematch.json', import.meta.url)));
  const db = createDatabase(process.env.DATABASE_URL);
  let replay;
  try { replay = await readBo3Replay(db, local.predictionId, local.snapshotSha256); }
  finally { await db.destroy(); }
  const { snapshot, ...inputs } = replay;
  const { cutoffAt, issuedAt, request, scenario, features } = snapshot;
  const fresh = () => structuredClone({ ...inputs, snapshot: { cutoffAt, issuedAt, request, scenario, features: { scenario: features.scenario } } });
  await t.test('independent database reads reproduce the observation and both original fives', () => {
    const witness = snapshot.targetReview.scheduleBinding.currentObservation;
    for (const field of ['id','snapshotSha256','endpoint','match','recordedAt','fetchedAt']) {
      assert.deepEqual(inputs.observation[field], witness[field]);
    }
    const bound = bindBo3Lineups(fresh());
    assert.deepEqual(bound.map(b => b.teamId), ['2706','14304']);
    for (const b of bound) assert.deepEqual(b.lineup, local.teams.find(team => team.providerTeamId === b.providerTeamId).lineup);
    const reordered = fresh();
    reordered.observation.match.opponents.reverse();
    assert.deepEqual(bindBo3Lineups(reordered), bound);
  });
  const cases = [
    ['another opponent', r => { r.observation.match.opponents[1].providerTeamId = '999999'; }, /schedule_target_mapping/],
    ['rescheduled start', r => { r.observation.match.scheduledAt = '2026-11-12T14:00:00.000Z'; }, /scheduled_start_changed/],
    ['new lineup revision', r => { r.scenario.revision++; }, /lineup_revision_changed/],
    ['player changed within the same revision', r => { r.scenario.input_snapshot.lineupB[0].playerId = '999999'; }, /lineup_input_changed/],
    ['feature lineup references an old revision', r => { r.snapshot.features.scenario.lineup.revision = '0'; }, /feature_lineup_revision_changed/],
    ['another meeting with the same teams', r => { r.observation.match.providerMatchId = '999999'; }, /meeting_changed/],
    ['another stage of the same edition', r => { r.observation.match.tournament.providerTournamentId = '999999'; }, /event_scope_changed/],
    ['another best-of', r => { r.observation.match.seriesBestOf = 5; }, /format_changed/],
    ['superseded target', r => { r.target.sha256 = '0'.repeat(64); }, /target_revision_changed/],
    ['schedule too old', r => { r.observation.fetchedAt = '2026-11-11T23:56:31.234Z'; }, /schedule_not_fresh/],
    ['schedule recorded a microsecond after cutoff', r => { r.observation.recordedAt = '2026-11-12T00:01:31.234001Z'; }, /schedule_after_cutoff/],
    ['start changes after inventory cutoff', r => { r.atMapIssue.observation.match.scheduledAt = '2026-11-12T14:00:00.000Z'; }, /scheduled_start_changed/],
    ['one more lineup revision between calculation and issuance', r => { r.atMapIssue.scenario.revision++; }, /lineup_revision_changed/],
  ];
  for (const [name, change, reason] of cases) await t.test(name, () => {
    const input = fresh();
    change(input);
    assert.throws(() => bindBo3Lineups(input), reason);
  });
});
