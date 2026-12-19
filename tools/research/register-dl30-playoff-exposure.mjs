import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {sha} from './exposure-ledger-core.mjs';
import {exposureSnapshot} from './shared-exposure.mjs';
import {collectExclusions} from './receive-dl30-h2-exclusions.mjs';
import {dl30Reservation,dl30Revision,reservedAt,reservedInventory,reviewedBindings,reviewSha}
  from './dl30-playoff-exposure.mjs';
import {screenExposure} from './dl30-swiss-h2-retrospective-screen.mjs';

export async function buildSnapshot() {
  const bytes = await readFile(new URL('../../docs/evidence/s3-09-dl30-playoff-exposure.json',import.meta.url));
  assert.equal(sha(bytes),'39941c444a3cdc36cf4019d079e5407416ce99aec22df84a1fdbd157f6cdfbba','changed_observed_ids');
  const {inventory,sources} = JSON.parse(bytes);
  const text = await exposureSnapshot('series-review',{...sources,exposure:sha(bytes),
    playoffReview:reviewSha,h2Reservation:dl30Reservation},inventory);
  assert.equal(sha(text),dl30Revision,'unexpected_projection_revision');
  return text;
}

function checkReservation({inventory,snapshot}) {
  assert(inventory,'awaiting_r4');
  const groups = reviewedBindings().filter(row=>Date.parse(row.firstAt)>Date.parse(reservedAt));
  assert.equal(groups.length,7,'unexpected_reservation_size');
  const scoped = reservedInventory(inventory,dl30Reservation,reservedAt,groups);
  const excluded = Object.fromEntries(Object.entries(scoped).map(([field,ids])=>[field,new Set(ids)]));
  const clear = groups.filter(row=>screenExposure({...row,meetingId:row.slot},excluded).status==='no_known_overlap');
  return {revisions:snapshot.revisions.length,observedAt:snapshot.observedAt,clearSlots:clear.map(r=>r.slot),
    clearMaps:clear.flatMap(r=>r.mapIds).length};
}

export async function sync(db,mode) {
  assert(['--check','--publish','--verify'].includes(mode),'expected_check_publish_or_verify');
  const text = await buildSnapshot(), publish = mode==='--publish';
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ'+(publish?'':' READ ONLY'));
  try {
    const initial = await collectExclusions(db);
    const before = checkReservation(initial);
    const present = initial.snapshot.revisions.includes(dl30Revision);
    let inserted = 0;
    if (publish && !present) {
      const result = await db.query(
        'INSERT INTO research_exposure_snapshots(sha256,snapshot_text) VALUES($1,$2) ON CONFLICT (sha256) DO NOTHING',
        [dl30Revision,text]);
      inserted = result.rowCount;
    }
    const current = inserted ? await collectExclusions(db) : initial;
    const after = checkReservation(current);
    assert.deepEqual(after.clearSlots,before.clearSlots,'changed_reserved_scope');
    const {snapshot} = current;
    const registered = snapshot.revisions.includes(dl30Revision);
    if (mode!=='--check') assert(registered,'dl30_revision_missing');
    const missing = {};
    for (const [field,ids] of Object.entries(JSON.parse(text).inventory)) {
      const all = new Set(snapshot.inventory[field]);
      missing[field] = ids.filter(id=>!all.has(id)).length;
      if (registered) assert.equal(missing[field],0,'incomplete_projection');
    }
    if (registered) assert(current.inventory.dl30H2,'missing_reservation_check');
    await db.query('COMMIT');
    return {revision:dl30Revision,registered,inserted,missing,...after};
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function main() {
  assert(process.argv.length===3 && process.env.RESEARCH_DATABASE_URL,'expected_mode_and_registry');
  const db = new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL,
    connectionTimeoutMillis:6000,statement_timeout:30000});
  try {
    await db.connect();
    console.log(JSON.stringify(await sync(db,process.argv[2])));
  } finally { await db.end(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  main().catch(error=>{
    console.error(/^[a-z0-9_]+$/.test(error.message)?error.message:'dl30_exposure_sync_failed');
    process.exitCode = 1;
  });
}
