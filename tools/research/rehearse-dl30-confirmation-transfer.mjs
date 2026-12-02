import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
import { createDatabase, PlayerCatalogueRepository, RoleProfileRepository, RosterCatalogueRepository, sql } from '../../packages/db/dist/index.js';
import { RosterCatalogueApplySchema, RostersCacheDataSchema } from '../../packages/contracts/dist/index.js';
import { LineupTemplateRepository } from '../../apps/api/dist/modules/catalog/lineup-templates-repository.js';
import { LineupTemplateWriteSchema } from '../../apps/api/dist/modules/catalog/lineup-templates-contract.js';

const [identityPath, output, mode, ...extras] = process.argv.slice(2);
assert(identityPath && output && !extras.length && (!mode || ['--rollback-test','--apply-working'].includes(mode)),
  'Expected copy identity JSON, new report path and an optional mode');
await assert.rejects(access(output), { code: 'ENOENT' });
const working = mode === '--apply-working';
const rollbackTest = mode === '--rollback-test';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function pinned(path, digest) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), digest);
  return JSON.parse(bytes);
}
const intake = '.tools/pc2-intake-20261202';
const comparison = await pinned('.tools/bo3-readiness-rollout-20261202/pc2-confirmation-comparison-2026-12-02T21-25-40-067Z.json',
  '4b448cff97395cd970ac79e0015389417eb7215fc1980ded09253946f355e5ab');
const evidence = await pinned(intake + '/pc1-dl30-integration-roles-20261202.json', comparison.pc2EvidenceSha256);
const copy = JSON.parse(await readFile(identityPath, 'utf8'));
assert.match(copy.name, /^dota_dl30_roster_rehearsal_[a-f0-9]{8}$/);
if (working) assert.equal(sha(await readFile(join(dirname(identityPath), 'pc1-before.dump'))), copy.dumpSha256);
const sourceUrl = new URL(parseEnv(await readFile(intake + '/local-db.env', 'utf8')).DATABASE_URL);
const targetUrl = new URL(process.env.DATABASE_URL);
assert(sourceUrl.hostname === '127.0.0.1' && sourceUrl.port === '55682' && sourceUrl.pathname === '/dota_pc2_handoff_20261202');
assert(['localhost', '127.0.0.1'].includes(targetUrl.hostname) && targetUrl.pathname === '/dota_analytics');
targetUrl.hostname = '127.0.0.1';
const destination = working ? 'dota_analytics' : copy.name;
targetUrl.pathname = '/' + destination;
const source = createDatabase(sourceUrl.href);
const targetDb = createDatabase(targetUrl.href);
const equalMembers = (a, b) => a.length === b.length && a.toSorted().join('|') === b.toSorted().join('|');
const rosterKeys = rows => rows.map(p => p.accountId + '/' + p.providerPlayerId);
const rolesKey = rows => rows.toSorted((a, b) => a.rolePos - b.rolePos).map(r => r.playerId + '/' + r.rolePos).join('|');

async function fingerprint(db, table) {
  const result = await sql`SELECT count(*)::int AS n,md5(coalesce(string_agg(row_hash,'' ORDER BY row_hash),'')) AS hash
    FROM (SELECT md5(to_jsonb(t)::text) AS row_hash FROM ${sql.id(table)} t) hashed`.execute(db);
  return result.rows[0];
}
async function fingerprints(db, tables) {
  return Object.fromEntries(await Promise.all(tables.map(async table => [table, await fingerprint(db, table)])));
}

const unchangedTables = ['matches', 'prediction_runs', 'app_users', 'bo3_readiness_observations',
  'upcoming_source_observations', 'upcoming_page_observations'];
const touched = ['owner_lineup_templates', 'expected_roster_catalogue_bindings', 'provider_player_links', 'role_profile_bindings'];
const rollback = new Error('test_rollback');
let report;
async function run(target) {
  assert.equal((await sql`SELECT current_database() AS name`.execute(target)).rows[0].name, destination);
  const owner = (await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(target)).rows[0].id;
  const catalogue = new RosterCatalogueRepository(target);
  const players = new PlayerCatalogueRepository(target);
  const roles = new LineupTemplateRepository(target);
  const profiles = new RoleProfileRepository(target);
  const [rosterRow] = (await sql`SELECT id::text,snapshot_text, snapshot_sha256 FROM upcoming_source_observations
    WHERE cache_key='tournament:22545' ORDER BY recorded_at DESC,id DESC LIMIT 1`.execute(target)).rows;
  assert.equal(rosterRow.id, comparison.rosterObservationId);
  assert.equal(sha(rosterRow.snapshot_text), rosterRow.snapshot_sha256.trim());
  const roster = RostersCacheDataSchema.parse(JSON.parse(rosterRow.snapshot_text));
  const pinnedTeams = new Map(evidence.meetings.flatMap(m => m.teams.map(t => [t.providerTeamId, t])));
  const planned = comparison.rows.filter(r => !r.pc1SameRoles && !r.missingAccounts && !r.unverifiedAccounts &&
    !r.conflictingLinks && !r.rosterDifferences && !(r.pc1ConfirmedAt > r.pc2ConfirmedAt) &&
    !(r.pc1BindingAt > r.pc2BindingAt && !r.pc1Same));
  assert.equal(planned.length, 11);
  const plan = [];
  for (const row of planned) {
    const saved = (await sql`SELECT b.binding,t.lineup FROM expected_roster_catalogue_bindings b
      JOIN owner_lineup_templates t ON t.id=${row.pc2RolesId}::bigint AND t.team_id=b.team_id AND t.owner_user_id=b.owner_user_id
      WHERE b.id=${row.pc2BindingId}::bigint AND b.provider_team_id=${row.teamId}::bigint`.execute(source)).rows[0];
    assert(saved?.binding.usable && saved.binding.players.length === 5 && saved.lineup.length === 5);
    const declared = roster.data.find(t => t.providerTeamId === row.teamId);
    assert(declared?.name);
    const org = saved.binding.source.team;
    assert(org && (org.provider === 'opendota' || (org.provider === 'pandascore' && org.externalTeamId === row.teamId)));
    const mapped = [];
    for (const p of saved.binding.players) {
      const position = saved.lineup.find(l => l.playerId === p.playerId)?.rolePos;
      assert(position && p.identityStatus === 'verified');
      assert(pinnedTeams.get(row.teamId).players.some(a => a.accountId === p.accountId && a.rolePos === position));
      assert(declared.players.some(a => a.providerPlayerId === p.providerPlayerId));
      const local = (await sql`SELECT id::text,nickname FROM players WHERE opendota_account_id=${p.accountId}::bigint`.execute(target)).rows[0];
      assert(local);
      assert((await players.cards([local.id])).some(c => c.id === p.accountId && c.localPlayerId === local.id));
      const link = await players.link(owner, p.providerPlayerId);
      assert(link.rows.every(l => l.accountId === p.accountId && l.playerId === local.id));
      mapped.push({ providerPlayerId: p.providerPlayerId, accountId: p.accountId, playerId: local.id,
        name: local.nickname, rolePos: position });
    }
    plan.push({ row, saved, declared, org, mapped });
  }
  const before = await fingerprints(target, [...unchangedTables, ...touched]);
  const og = comparison.rows.find(r => r.team === 'OG');
  const ogBefore = await catalogue.latest(owner, og.teamId);
  const ogRoles = await roles.current(ogBefore.teamId);
  const excludedIds = comparison.rows.filter(row => !planned.includes(row)).map(row => row.teamId);
  async function untouchedTeams() {
    const r = await sql`SELECT DISTINCT ON (b.provider_team_id) b.provider_team_id,to_jsonb(b) AS binding,
      (SELECT to_jsonb(t) FROM owner_lineup_templates t WHERE team_id=b.team_id ORDER BY revision DESC LIMIT 1) AS roles
      FROM expected_roster_catalogue_bindings b WHERE b.provider_team_id=ANY(${excludedIds}::bigint[])
      ORDER BY b.provider_team_id,b.revision DESC`.execute(target);
    return r.rows;
  }
  const excludedBefore = await untouchedTeams();

  async function apply() {
    const changes = [];
    for (const { row, saved, declared, org, mapped } of plan) {
      let binding = await catalogue.latest(owner, row.teamId);
      const sameFive = binding?.usable && equalMembers(rosterKeys(binding.players), rosterKeys(mapped));
      if (!sameFive && binding) {
        assert(binding.recordedAt <= row.pc2BindingAt, 'Newer target roster');
        assert.equal(binding.source.team?.provider, org.provider);
        assert.equal(binding.source.team?.externalTeamId, org.externalTeamId);
      }
      const team = binding ? { id: binding.teamId, name: binding.teamName } :
        org.provider === 'pandascore' ? await catalogue.pandaTeam(row.teamId, declared.name, roster.source) :
          await catalogue.openDotaTeam(org.externalTeamId, declared.name, null, org.fetchedAt);
      const lineup = mapped.map(p => ({ playerId: p.playerId, rolePos: p.rolePos }));
      const prior = await roles.current(team.id);
      const sameRoles = prior && rolesKey(prior.lineup) === rolesKey(lineup);
      if (sameFive && sameRoles) continue;
      assert(sameRoles || !prior || prior.confirmedAt <= row.pc2ConfirmedAt, 'Newer target roles');
      if (!sameFive) {
        const selected = await Promise.all(mapped.map(async p => ({ providerPlayerId: p.providerPlayerId,
          accountId: p.accountId, localPlayerId: p.playerId, linkToken: (await players.link(owner, p.providerPlayerId)).token })));
        const request = RosterCatalogueApplySchema.parse({ requestId: randomUUID(), providerTeamId: row.teamId,
          teamId: org.externalTeamId, teamProvider: org.provider, registrySha256: null, confirmedByOwner: true,
          expectedRevision: binding?.revision ?? 0, rosterSha256: roster.source.payloadSha256, players: selected });
        binding = await catalogue.save(owner, request, { providerTeamId: row.teamId, teamId: team.id,
          teamName: team.name, revision: request.expectedRevision + 1, recordedAt: new Date().toISOString(), usable: true,
          players: selected.map((p, i) => ({ ...p, playerId: mapped[i].playerId, name: mapped[i].name,
            proMaps: 0, identityStatus: 'verified' })),
          source: { ...saved.binding.source, localCards: undefined, rosterFetchedAt: roster.source.fetchedAt,
            rosterSha256: roster.source.payloadSha256 } }, declared.players);
        assert(binding.usable && equalMembers(rosterKeys(binding.players), rosterKeys(mapped)));
        const profile = await profiles.binding(owner, team.id);
        await profiles.saveBinding(owner, team.id, { requestId: randomUUID(), expectedRevision: profile.revision,
          confirmedByOwner: true, binding: { ...profile.binding, pandaTournamentId: '22545', pandaTeamId: row.teamId,
            pandaPlayers: mapped.map(p => ({ playerId: p.playerId, providerPlayerId: p.providerPlayerId })) } });
      }
      if (!sameRoles) await roles.save(owner, team.id, LineupTemplateWriteSchema.parse({
        requestId: randomUUID(), expectedRevision: prior?.revision ?? 0, confirmedByOwner: true, lineup }));
      changes.push({ team: row.team, providerTeamId: row.teamId, pc2BindingId: row.pc2BindingId, pc2RolesId: row.pc2RolesId,
        localTeamId: team.id, localBindingRevision: binding.revision, rosterWritten: !sameFive, rolesWritten: !sameRoles });
    }
    return changes;
  }
  const changes = await apply();
  if (!working || changes.length) {
    assert.equal(changes.filter(r => r.rosterWritten).length, 8);
    assert.equal(changes.filter(r => r.rolesWritten).length, 11);
  }
  for (const { row, mapped } of plan) {
    const binding = await catalogue.latest(owner, row.teamId);
    assert(binding.usable && equalMembers(rosterKeys(binding.players), rosterKeys(mapped)));
    const confirmed = await roles.current(binding.teamId);
    assert.equal(rolesKey(confirmed.lineup), rolesKey(mapped));
  }
  assert.deepEqual(await roles.current(ogBefore.teamId), ogRoles);
  assert.deepEqual(await untouchedTeams(), excludedBefore);
  const after = await fingerprints(target, touched);
  assert.deepEqual(await apply(), []);
  assert.deepEqual(await fingerprints(target, touched), after);
  assert.deepEqual(await fingerprints(target, unchangedTables), Object.fromEntries(unchangedTables.map(t => [t, before[t]])));
  report = { format: 'dl30-confirmation-transfer-v2', database: destination,
    mode: working ? 'working' : rollbackTest ? 'rollback_test' : 'rehearsal', source: comparison.pc2EvidenceSha256,
    backupSha256: copy.dumpSha256, rosterObservationId: rosterRow.id, changes, verifiedRoles: 55, replayChanges: 0,
    preservedOgRevision: ogRoles.revision, excludedTeams: excludedIds.length, before, after };
  if (rollbackTest) throw rollback;
}

try {
  try {
    await targetDb.transaction().setIsolationLevel('serializable').execute(run);
  } catch (error) {
    if (error !== rollback) throw error;
    assert.deepEqual(await fingerprints(targetDb, Object.keys(report.before)), report.before);
    report.rollbackVerified = true;
  }
  await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log({ teams: report.changes.length, fives: report.changes.filter(r => r.rosterWritten).length,
    roles: report.verifiedRoles, replay: report.replayChanges, ogRevision: report.preservedOgRevision,
    mode: report.mode, rollbackVerified: report.rollbackVerified ?? null });
} finally {
  await Promise.allSettled([source.destroy(), targetDb.destroy()]);
}
