import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createDatabase, sql} from '../../packages/db/dist/index.js';
import {RosterCatalogueRepository} from '../../packages/db/dist/roster-catalogue-repository.js';
import {sha} from './exposure-ledger-core.mjs';

const format = 'shared-confirmed-lineups-v1';
const origins = ['pc1', 'pc2'];
const encoded = value => Buffer.from(JSON.stringify(value));
const digest = value => sha(encoded(value));
const positiveId = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value);
const reportName = origin => `${format}-${origin}.json`;

export function projectLineup(binding, template) {
  if (!binding?.usable || !template) return null;
  const players = [...template.lineup].sort((a, b) => a.rolePos - b.rolePos).map(role => {
    const player = binding.players.find(p => p.playerId === role.playerId);
    return player && {role: role.rolePos, accountId: player.accountId, providerPlayerId: player.providerPlayerId};
  });
  if (players.some(p => !p)) return null;
  return {
    providerTeamId: binding.providerTeamId,
    bindingRevision: binding.revision,
    boundAt: binding.recordedAt,
    rosterSha256: binding.source.rosterSha256,
    roleRevision: template.revision,
    rolesConfirmedAt: template.confirmedAt.toISOString(),
    players
  };
}

function validate(snapshot, origin) {
  assert(origins.includes(origin) && snapshot?.format === format && snapshot.origin === origin);
  assert(Array.isArray(snapshot.lineups) && Array.isArray(snapshot.unavailable));
  const ids = [...snapshot.lineups.map(r => r.providerTeamId), ...snapshot.unavailable];
  assert(ids.every(positiveId) && new Set(ids).size === ids.length);
  for (const row of snapshot.lineups) {
    assert([row.bindingRevision, row.roleRevision].every(v => Number.isSafeInteger(v) && v > 0));
    assert([row.boundAt, row.rolesConfirmedAt].every(v => typeof v === 'string' && Number.isFinite(Date.parse(v))));
    assert(/^[a-f0-9]{64}$/.test(row.rosterSha256));
    assert(Array.isArray(row.players) && row.players.length === 5);
    assert(row.players.every((p, i) => p.role === i + 1 && positiveId(p.providerPlayerId) &&
      positiveId(p.accountId) && BigInt(p.accountId) <= 4294967295n));
    assert.equal(new Set(row.players.map(p => p.accountId)).size, 5);
    assert.equal(new Set(row.players.map(p => p.providerPlayerId)).size, 5);
  }
  return snapshot;
}

export function compareLineups(local, incoming) {
  validate(local, local.origin);
  validate(incoming, incoming.origin);
  assert.notEqual(local.origin, incoming.origin);
  const byTeam = new Map(local.lineups.map(row => [row.providerTeamId, row]));
  return incoming.lineups.map(remote => {
    const current = byTeam.get(remote.providerTeamId) ?? null;
    const status = current
      ? digest(current.players) === digest(remote.players) ? 'matching' : 'different'
      : local.unavailable.includes(remote.providerTeamId) ? 'local_unverified' : 'remote_only';
    return {providerTeamId: remote.providerTeamId, status, local: current, incoming: remote};
  });
}

async function collect(db, origin) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const {rows: owners} = await sql`SELECT id FROM app_users WHERE is_active AND account_role='owner'`.execute(tx);
    assert.equal(owners.length, 1, 'Expected one active owner');
    const owner = owners[0].id;
    const {rows: teams} = await sql`
      SELECT DISTINCT provider_team_id::text AS "providerTeamId"
      FROM expected_roster_catalogue_bindings WHERE owner_user_id=${owner}::uuid ORDER BY 1
    `.execute(tx);
    const repo = new RosterCatalogueRepository(tx);
    const snapshot = {format, origin, lineups: [], unavailable: []};
    for (const {providerTeamId} of teams) {
      const binding = await repo.latest(owner, providerTeamId);
      if (!binding) continue; // This legacy v1 exporter handles general registrations only.
      const {rows: [template]} = await sql`
        SELECT revision, lineup, confirmed_at AS "confirmedAt"
        FROM owner_lineup_templates WHERE team_id=${binding.teamId}::bigint AND request->'scope' IS NULL
        ORDER BY revision DESC LIMIT 1
      `.execute(tx);
      const lineup = projectLineup(binding, template);
      if (lineup) snapshot.lineups.push(lineup);
      else snapshot.unavailable.push(providerTeamId);
    }
    return validate(snapshot, origin);
  });
}

async function latest(db, origin) {
  const prefix = Buffer.from('{"format":"shared-research-report-v1","name":"' + reportName(origin) + '",');
  const {rows: [row]} = await sql`
    SELECT body, sha256 FROM public.research_artifacts
    WHERE CASE WHEN octet_length(body)<=4096 THEN substring(body FROM 1 FOR ${prefix.length}) END = ${prefix}
    ORDER BY stored_at DESC, sha256 LIMIT 1
  `.execute(db);
  if (!row) return null;
  assert.equal(sha(row.body), row.sha256);
  const {sha256, reportFormat} = JSON.parse(row.body);
  assert(reportFormat === format && /^[a-f0-9]{64}$/.test(sha256));
  const {rows: [file]} = await sql`SELECT body FROM public.research_artifacts WHERE sha256=${sha256}`.execute(db);
  assert(file && sha(file.body) === sha256);
  return {sha256, snapshot: validate(JSON.parse(file.body), origin)};
}

export async function publishLineups(db, origin, readLocal) {
  assert(origins.includes(origin));
  return db.transaction().execute(async tx => {
    await sql`SET LOCAL lock_timeout='20s'`.execute(tx);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${reportName(origin)}, 0))`.execute(tx);
    const snapshot = validate(await readLocal(), origin);
    const body = encoded(snapshot);
    const sha256 = sha(body);
    const head = await latest(tx, origin);
    const result = {origin, sha256, name: reportName(origin), lineups: snapshot.lineups.length, unavailable: snapshot.unavailable.length};
    if (head?.sha256 === sha256) return {...result, status: 'unchanged'};
    // Link each publication to its predecessor so a return to a previous snapshot advances the index.
    const index = encoded({format:'shared-research-report-v1', name:result.name, reportFormat:format,
      sha256, previousSha256:head?.sha256 ?? null, publishedAt:new Date().toISOString()});
    for (const bytes of [body, index]) {
      await sql`INSERT INTO public.research_artifacts(sha256,body) VALUES(${sha(bytes)},${bytes})
        ON CONFLICT(sha256) DO NOTHING`.execute(tx);
    }
    return {...result, status: 'published'};
  });
}

async function main(mode, origin, ...extra) {
  assert(['publish', 'review', 'preview'].includes(mode) && origins.includes(origin) && !extra.length,
    'Usage: shared-confirmed-lineups.mjs preview|publish|review pc1|pc2');
  const localUrl = new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(localUrl.hostname));
  const local = createDatabase(localUrl.href);
  const shared = mode === 'preview' ? null : createDatabase(new URL(process.env.RESEARCH_DATABASE_URL).href);
  try {
    const readLocal = () => collect(local, origin);
    if (mode === 'publish') return await publishLineups(shared, origin, readLocal);
    const snapshot = await readLocal();
    if (mode === 'preview') return {origin, sha256: digest(snapshot), lineups:snapshot.lineups.length, unavailable:snapshot.unavailable.length};
    const remote = origins.find(pc => pc !== origin);
    const head = await latest(shared, remote);
    if (!head) return {status:'no_snapshot', origin:remote};
    return {status:'review', sha256:head.sha256, origin:remote, unavailable:head.snapshot.unavailable,
      teams:compareLineups(snapshot, head.snapshot)};
  } finally {
    await Promise.all([local.destroy(), shared?.destroy()]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await main(...process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error('Lineup exchange failed', error.code ?? error.name);
    process.exitCode = 1;
  }
}
