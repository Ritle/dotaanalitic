import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import pg from 'pg';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {readSharedH2Reservation} from './dl30-h2-shared-membership.mjs';
import {dl30Reservation as reservationSha, tagRegisteredInventory} from './dl30-playoff-exposure.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {fromKeys, readSharedExposure} from './shared-exposure.mjs';
import {h2R4Sha256 as baselineSha, readR4} from './h2-screen-sources.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const encode = value => Buffer.from(JSON.stringify(value) + '\n');

export function mergeExclusions(reservation, baselineBytes, snapshot) {
  assert.equal(sha(baselineBytes), reservation.data.baselineSha256, 'baseline_digest_mismatch');
  assert(reservation.data.registryRevisions.every(revision => snapshot.revisions.includes(revision)),
    'registered_exposure_revision_missing');
  const baseline = JSON.parse(baselineBytes);
  const inventories = [baseline, snapshot.inventory];
  const keys = inventories.flatMap(inventory => [
    ...inventory.openDotaSeriesIds.map(id => JSON.stringify(['opendota', id])),
    ...inventory.pandaScoreMeetingIds.map(id => JSON.stringify(['pandascore', id]))
  ]);
  return fromKeys(inventories.flatMap(inventory => inventory.mapIds), keys);
}

export async function collectExclusions(db) {
  const reservation = await readSharedH2Reservation(db);
  assert(reservation?.sha256 === reservationSha && reservation.data.baselineSha256 === baselineSha,
    'unexpected_dl30_reservation');
  const snapshot = await readSharedExposure(db);
  const baseline = await readR4(db);
  const inventory = baseline ? await tagRegisteredInventory(db,reservation,snapshot,
    mergeExclusions(reservation,baseline,snapshot),JSON.parse(baseline)) : null;
  return {status: inventory ? 'exclusions_ready' : 'awaiting_r4', baselineSha256: baselineSha,
    reservationSha256: reservationSha, snapshot, inventory};
}

export async function readExclusionIntake(db) {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const result = await collectExclusions(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

export async function saveExclusionIntake(result, directory) {
  const {inventory, snapshot, ...summary} = result;
  if (!inventory) return {...summary, observedAt: snapshot.observedAt, revisions: snapshot.revisions.length};
  await mkdir(directory, {recursive: true});
  const bytes = encode(inventory), digest = sha(bytes);
  const output = join(directory, digest + '.json');
  const snapshotBytes = encode(snapshot), snapshotSha256 = sha(snapshotBytes);
  await publishArchiveBytes(join(directory, snapshotSha256 + '.snapshot.json'), snapshotBytes);
  await publishArchiveBytes(output, bytes);
  return {...summary, output, sha256: digest, snapshotSha256, observedAt: snapshot.observedAt,
    revisions: snapshot.revisions.length,
    counts: Object.fromEntries(Object.keys(snapshot.inventory).map(field => [field, inventory[field].length]))};
}

async function main() {
  assert(process.argv.length === 2, 'expected_no_arguments');
  assert(process.env.RESEARCH_DATABASE_URL, 'research_database_url_required');
  const db = new pg.Client({connectionString: process.env.RESEARCH_DATABASE_URL,
    connectionTimeoutMillis: 5000, statement_timeout: 30000});
  await db.connect();
  try {
    return await saveExclusionIntake(await readExclusionIntake(db), join(root, '.tools', 'dl30-h2-exclusions'));
  } finally { await db.end(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then(result => {
    console.log(JSON.stringify(result));
    if (result.status !== 'exclusions_ready') process.exitCode = 2;
  }).catch(error => {
    console.error(/^[a-z0-9_]+$/.test(error.message) ? error.message : 'dl30_h2_exclusion_intake_failed');
    process.exitCode = 1;
  });
}
