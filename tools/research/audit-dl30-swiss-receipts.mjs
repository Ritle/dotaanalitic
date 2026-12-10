import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import pg from 'pg';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const [output, ...extra] = process.argv.slice(2);
assert(output && !extra.length, 'expected_new_audit_path');
async function frozen(path, digest) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), digest, 'changed_input: '+path);
  return JSON.parse(bytes);
}
const pins = {
  crosswalk: 'bad74b17f4bfa175578ccb7e6ee81cbbf241041d90d9b5b4d2471935e26bb781',
  mapClocks: '2ab7aeb770eac8aacc1abb322608249c82b36c56b4b091e307117510c4f452c2',
  policy: '77fa352544f4938e8b1cd69a2772894cff6b34df4b954e97677d36ea10ce388f',
  swiss: '5d6015e97563ed366f5ec40ec3c941c3896607b29c1e0b0735431bd5be2b55f0',
};
const reports = {
  choice: '6143c6bcc8ec018e818d63594093d22762dbf5ab2281cecc0ac5929893812980',
  close: 'e2a1c52f56e6d03434b32f30da79805e29aed78b66c51d78e1b94cfe3d4e5fc1',
  peerArchive: 'aedd7b9c96ea78baa3a0e1d0cc53846077dbc8bf012bfcdef4c5fde5aa7d948c',
  peerRosters: '9b80924081a4e6db533e764f1265aac45f9b5a1ffacab685c1f76a38a9d7a911',
  roundTwo: '3aabfdee7c3a4a19cc2c56b9f53218c1ed3e8acbcfe7c5bb9105730249177fd2',
};
const crosswalk = await frozen('.tools/pc2-h2-dl30-swiss-crosswalk-20261210.json', pins.crosswalk);
const clocks = await frozen('.tools/pc2-h2-dl30-swiss-od-projection-20261210.json', pins.mapClocks);
const policy = await frozen('tools/research/player-hero-conditional-future-policy.json', pins.policy);
const swiss = await frozen('tools/research/player-hero-dl30-swiss-proposal.json', pins.swiss);
assert.equal(swiss.parent.sha256, pins.policy);
const deadline = swiss.window.decisionDeadline;
const candidateSeries = crosswalk.ledger.filter(s => s.exposure.status === 'no_known_overlap');
const ids = candidateSeries.flatMap(s => s.maps.map(m => m.mapId));
const startById = new Map(clocks.rows.map(r => [r.map_id, r.start_time * 1000]));
assert(ids.length === 140 && new Set(ids).size === ids.length && ids.every(id => startById.has(id)));

const local = new URL(process.env.DATABASE_URL);
assert(['localhost','127.0.0.1','[::1]'].includes(local.hostname) && local.pathname === '/dota_analytics_current');
async function readOnly(url, action) {
  const db = new pg.Client({connectionString: url, connectionTimeoutMillis: 8000, statement_timeout: 30000});
  try {
    await db.connect();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await action(db);
  } finally { await db.end(); }
}
const registry = await readOnly(process.env.RESEARCH_DATABASE_URL, async db => {
  const docs = {};
  for (const [name, digest] of Object.entries(reports)) {
    const {rows: [row]} = await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1', [digest]);
    assert(row && sha(row.body) === digest, 'missing_registry_evidence: '+name);
    docs[name] = JSON.parse(row.body);
  }
  assert.equal(docs.choice.protocol, 'swiss_stage');
  assert(docs.choice.proposalSha256 === pins.swiss && docs.choice.selectedAt < deadline);
  assert(docs.close.stage.proposalSha256 === pins.swiss && docs.close.stage.checkedAt >= deadline &&
    docs.close.stage.reasons.includes('DECISION_DEADLINE_PASSED') && docs.close.database.status === 'not_registered');
  assert.equal(docs.peerRosters.tournamentId, '22545');
  const round = day => crosswalk.ledger.filter(r => r.day === day).map(r => r.pandaScoreMeetingId).sort();
  assert.deepEqual(docs.peerRosters.meetings.map(m => String(m.id)).sort(), round('2026-12-02'));
  assert.deepEqual(docs.roundTwo.rows.map(m => m.meeting).sort(), round('2026-12-03'));
  assert(docs.peerArchive.files.every(f => f.path.includes('blast-ix-h2-')));
  return {protocolChosenAt: docs.choice.selectedAt, checkedAfterDeadlineAt: docs.close.stage.checkedAt,
    statusAtClose: docs.close.database.status, reasonsAtClose: docs.close.stage.reasons,
    peerRosterMeetings: docs.peerRosters.meetings.length, peerArchiveBlastFiles: docs.peerArchive.files.length,
    secondRoundPurpose: docs.roundTwo.purpose, secondRoundMeetings: docs.roundTwo.rows.length};
});
const headers = await readOnly(local.href, async db => {
  const {rows: registrations} = await db.query('SELECT digest, observed_at FROM dl30_swiss_receipts ORDER BY observed_at');
  const {rows: sourceRows} = await db.query(`SELECT match_id::text AS map, fetched_at AS observed, 'draft' AS kind, false AS conflict
    FROM match_draft_source_observations WHERE match_id=ANY($1::bigint[])
    UNION ALL SELECT coalesce(match_id::text,provider_match_id), fetched_at, 'source',
      provider='opendota' AND match_id IS NOT NULL AND provider_match_id IS NOT NULL AND provider_match_id<>match_id::text
    FROM match_source_snapshots WHERE match_id=ANY($1::bigint[])
    OR (provider='opendota' AND provider_match_id=ANY($1::text[]))
    UNION ALL SELECT coalesce(canonical_match_id::text,provider_match_id), fetched_at, 'ingest',
      provider='opendota' AND canonical_match_id IS NOT NULL AND provider_match_id IS NOT NULL AND provider_match_id<>canonical_match_id::text
    FROM provider_ingest_receipts WHERE canonical_match_id=ANY($1::bigint[])
    OR (provider='opendota' AND provider_match_id=ANY($1::text[]))
    UNION ALL SELECT b.requested_match_id::text, c.recorded_at, 'bound_owner_capture', false
    FROM owner_draft_native_bindings b JOIN owner_draft_captures c ON c.id=b.capture_id
    WHERE b.status='verified' AND b.requested_match_id=ANY($1::bigint[])
    ORDER BY map, observed, kind`, [ids]);
  // An OpenDota ID disagreeing with a canonical ID needs manual investigation.
  assert(sourceRows.every(r => !r.conflict && ids.includes(r.map)), 'conflicting_canonical_map_id');
  const {rows: [counts]} = await db.query(`SELECT
    (SELECT count(*)::int FROM owner_draft_captures) AS captures,
    (SELECT count(*)::int FROM owner_draft_native_bindings WHERE status='verified') AS verified_bindings`);
  return {registrations, counts, sourceRows};
});
const maps = ids.map(map => {
  const rows = headers.sourceRows.filter(r => r.map === map);
  return {map, startAt: new Date(startById.get(map)).toISOString(), headers: rows,
    preStartHeaders: rows.filter(r => r.observed.getTime() < startById.get(map)).length};
});
const summary = {candidateSeries: candidateSeries.length, candidateMaps: maps.length,
  localRegistrations: headers.registrations.length, mapsWithHeaders: maps.filter(m => m.headers.length).length,
  mapsWithPreStartHeaders: maps.filter(m => m.preStartHeaders).length};
const audit = {format: 'dl30-swiss-primary-receipt-audit-v1', checkedAt: new Date().toISOString(),
  pins, reports, deadline, preStartPersistenceRequiredForConditional: policy.cohort.preStartPersistenceRequiredForThisCohort,
  registry, localRegistrations: headers.registrations, localCaptureCounts: headers.counts, summary, maps,
  remotePc1DatabaseInspected: false, scoringPerformed: false};
const bytes = JSON.stringify(audit, null, 2)+'\n';
await writeFile(output, bytes, {flag: 'wx'});
console.log(JSON.stringify({summary, registry, sha256: sha(bytes)}));
