import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { canonicalContextJson, createDatabase, sql } from '../../packages/db/dist/index.js';
import { V1RuntimeRepository } from '../../packages/db/dist/v1-runtime-repository.js';
import { namedArchiveRows } from './bo3-archive-dump.mjs';

// Inspection and restore-drill receipts on PC 2. Times are upper bounds for presence on this PC.
const receipts = [
  { sha256: '6403c3a93354e248d844f0a9fe15732f47be9d2d8c40ede5d2ebd9afccd98668', seenAt: '2026-11-18T23:38:37.990Z' },
  { sha256: '2fcf65fbc2be28d2a978ba2a1c8fe59c9a6603f3d6d9a09749803f594a07beff', seenAt: '2026-11-30T11:02:29.287Z' }
];
const hash = data => createHash('sha256').update(data).digest('hex');
const iso = value => value === '\\N' ? null : new Date(value).toISOString();
// Ordered journal digest from the preceding DATA-01 audit. Keep this replay scoped to the same snapshots.
const journalDigest = '8cea1c1098fc50b05989198d125d1977f8136d02cfde5d1d609329e73f368a98';

async function archiveProofs(path, receipt) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  assert.equal(digest.digest('hex'), receipt.sha256, 'unexpected archive');
  const proofs = new Map();
  for (const row of namedArchiveRows(path, 'player_account_evidence')) {
    const body = { playerId: row.player_id, externalAccountId: row.external_account_id, provider: row.provider,
      status: row.link_status, source: row.source, evidenceRef: row.evidence_ref === '\\N' ? null : row.evidence_ref,
      eventAt: iso(row.event_at), knownAt: iso(row.known_at), fetchedAt: iso(row.fetched_at) };
    const identityHash = hash(canonicalContextJson(body));
    assert.equal(identityHash, row.evidence_sha256, 'archive proof integrity');
    proofs.set('proof:' + row.id, identityHash);
  }
  return { ...receipt, proofs };
}

// Stream the snapshot table because its COPY text can exceed the normal archive reader's buffer.
async function snapshotDigests(path) {
  const child = spawn(process.env.PG_RESTORE || 'pg_restore', ['-a', '-t', 'v1_runtime_snapshots', '-f', '-', path],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(Error('archive snapshot read failed')));
  });
  const result = new Map();
  const scan = async () => {
    let columns, complete = false;
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!columns) {
        const header = /^COPY public\.v1_runtime_snapshots \((.+)\) FROM stdin;$/.exec(line);
        if (header) columns = header[1].split(', ');
      } else if (line === '\\.') complete = true;
      else if (!complete) {
        const fields = line.split('\t');
        const id = fields[columns.indexOf('prediction_id')], sha = fields[columns.indexOf('snapshot_sha256')];
        assert(id && /^[a-f0-9]{64}$/.test(sha) && !result.has(id), 'invalid snapshot manifest');
        result.set(id, sha);
      }
    }
    assert(complete, 'incomplete snapshot manifest');
  };
  await Promise.all([done, scan()]);
  return result;
}

async function audit(tx, repo, archives, importedSnapshots) {
  const rows = (await sql`SELECT s.owner_user_id, s.request_id, s.snapshot_sha256 FROM v1_runtime_snapshots s
    JOIN prediction_runs p ON p.id=s.prediction_id WHERE p.created_at<'2026-12-01T00:00:00Z'::timestamptz
    ORDER BY s.request_id`.execute(tx)).rows;
  assert.equal(hash(rows.map(row => row.snapshot_sha256).join('')), journalDigest, 'unexpected journal cohort');
  const currentRows = (await sql`SELECT id::text, evidence_sha256 FROM player_account_evidence`.execute(tx)).rows;
  const current = new Map(currentRows.map(row => ['proof:' + row.id, row.evidence_sha256]));
  const groups = {}, families = new Map();
  const unique = new Set(), selected = new Set();
  for (const row of rows) {
    const { id, sha256, snapshot } = await repo.get(row.owner_user_id, row.request_id, tx);
    const imported = importedSnapshots.has(id);
    if (imported) assert.equal(sha256, importedSnapshots.get(id), 'imported snapshot mismatch');
    const key = imported ? 'inTransferredDump' : 'absentFromTransferredDump';
    const g = groups[key] ??= { snapshots: 0, issued: 0, slots: 0, slotsCorroborated: 0, inventoryUses: 0,
      inventoryCorroborated: 0, uniqueInventory: new Set(), uniqueLineup: new Set(), inventoryInTransferredDump: new Set(),
      firstCutoff: snapshot.cutoffAt, lastCutoff: snapshot.cutoffAt };
    if (snapshot.cutoffAt < g.firstCutoff) g.firstCutoff = snapshot.cutoffAt;
    if (snapshot.cutoffAt > g.lastCutoff) g.lastCutoff = snapshot.cutoffAt;
    g.snapshots++;
    if (snapshot.status === 'done') g.issued++;
    const withinCutoff = new Set(), inventory = new Map();
    for (const { observationId, ...body } of snapshot.source.source.identities) {
      if (body.status !== 'verified') continue;
      const digest = hash(canonicalContextJson(body));
      assert.equal(current.get(observationId), digest, 'current and frozen account proofs differ');
      assert(!inventory.has(observationId), 'duplicate proof id');
      inventory.set(observationId, digest);
      unique.add(digest);
      const family = body.source.split(':')[0];
      if (!families.has(family)) families.set(family, { inventory: new Set(), lineup: new Set() });
      families.get(family).inventory.add(digest);
      g.uniqueInventory.add(digest);
      g.inventoryUses++;
      if (archives[0].proofs.get(observationId) === digest) g.inventoryInTransferredDump.add(digest);
      if (archives.some(a => a.seenAt <= snapshot.cutoffAt && a.proofs.get(observationId) === digest)) {
        withinCutoff.add(observationId);
        g.inventoryCorroborated++;
      }
    }
    const slots = [...snapshot.features.teamA, ...snapshot.features.teamB];
    assert.equal(slots.length, 10);
    const byId = new Map(snapshot.source.source.identities.map(p => [p.observationId, p]));
    for (const slot of slots) {
      g.slots++;
      for (const ref of slot.identityProofIds) {
        const proof = byId.get(ref), digest = inventory.get(ref);
        assert(digest && proof.playerId === slot.playerId && proof.externalAccountId === slot.accountId, 'slot proof mismatch');
        selected.add(digest);
        g.uniqueLineup.add(digest);
        families.get(proof.source.split(':')[0]).lineup.add(digest);
      }
      if (slot.identityProofIds.some(ref => withinCutoff.has(ref))) g.slotsCorroborated++;
    }
  }
  assert.equal(groups.inTransferredDump?.snapshots, importedSnapshots.size, 'archive snapshots absent in journal');
  return { snapshots: rows.length, journalDigest, groups, uniqueInventory: unique.size, uniqueLineup: selected.size,
    families: Object.fromEntries(families) };
}

const paths = process.argv.slice(2);
assert.equal(paths.length, 2, 'expected November 18 transfer dump and November 30 PC2 dump');
const url = new URL(process.env.DATABASE_URL);
assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/dota_analytics_current', 'expected local PC2 database');
const archives = [];
for (const [i, path] of paths.entries()) archives.push(await archiveProofs(path, receipts[i]));
const imported = await snapshotDigests(paths[0]);
const db = createDatabase(url.href);
try {
  const report = await db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    return audit(tx, new V1RuntimeRepository(db), archives, imported);
  });
  console.log(JSON.stringify(report, (_, v) => v instanceof Set ? v.size : v, 2));
} finally { await db.destroy(); }
