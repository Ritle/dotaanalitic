import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {sha} from './exposure-ledger-core.mjs';
import {dl31ReviewUsage,prepareDl31OwnerReview} from './prepare-dl31-registration.mjs';

async function receipt(db) {
  const {rows:[row]} = await sql`SELECT r.digest,r.observed_at,p.owner_id FROM dl31_registration_receipts r
    JOIN dl31_registration_plans p USING (digest) WHERE r.singleton`.execute(db);
  return row;
}

function status(row) {
  return row ? {status:'registered',registrationPerformed:true,receiptSha256:row.digest,
    observedAt:row.observed_at.toISOString(),collectionAllowed:false,activationAllowed:false}
    : {status:'not_registered',registrationPerformed:false};
}

export async function dl31ReceiptStatus(db) {
  try { return status(await receipt(db)); }
  catch (error) {
    if (error.code === '42P01') return {status:'registration_schema_required',registrationPerformed:false};
    throw error;
  }
}

export async function registerDl31(db, owner, digest, prepare) {
  assert(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(owner) && /^[a-f0-9]{64}$/.test(digest),
    'owner_uuid_and_review_sha_required');
  const checkExisting = row => {
    assert(row.digest === digest && row.owner_id === owner.toLowerCase(),'dl31_receipt_conflict');
    return status(row);
  };
  const previous = await receipt(db);
  if (previous) return checkExisting(previous);
  // Rebuild outside each short write transaction. Both passes read the shared registry.
  for (const phase of ['plan','receipt']) {
    const {rows:[clock]} = await sql`SELECT conditional_real_registration_clock() AS at`.execute(db);
    const review = await prepare(clock.at.toISOString());
    if (!review.evidence) return review;
    const evidence = JSON.stringify(review.evidence);
    assert(review.status === 'awaiting_owner_review' && review.digest === digest && sha(evidence) === digest,
      'owner_review_digest_changed');
    assert.equal(sha(review.inventoryText),review.evidence.exclusionUnionSha256,'dl31_exclusions_changed');
    const result = await db.transaction().setIsolationLevel('read committed').execute(async tx => {
      await sql`SET LOCAL synchronous_commit = 'on'`.execute(tx);
      await sql`SET LOCAL lock_timeout = '30s'`.execute(tx);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('dl31_registration',0))`.execute(tx);
      const observed = await receipt(tx);
      if (observed) return checkExisting(observed);
      if (phase === 'plan') {
        await sql`INSERT INTO dl31_registration_plans(digest,owner_id,evidence,inventory_text)
          VALUES(${digest},${owner}::uuid,${evidence},${review.inventoryText}) ON CONFLICT(digest) DO NOTHING`.execute(tx);
        const {rows:[saved]} = await sql`SELECT owner_id FROM dl31_registration_plans WHERE digest=${digest}`.execute(tx);
        assert.equal(saved.owner_id,owner.toLowerCase(),'dl31_plan_owner_changed');
        return null;
      }
      await sql`INSERT INTO dl31_registration_receipts(digest) VALUES(${digest})`.execute(tx);
      return checkExisting(await receipt(tx));
    });
    if (result) return result;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [action,owner,digest,...args] = process.argv.slice(2);
  // A retry using the former nine arguments can still retrieve its immutable receipt.
  // Creating a new plan always goes through the current package-only preparation.
  assert((action === 'status' && process.argv.length === 3) ||
    (action === 'register-owner-approved' && [7,8,9].includes(args.length)),
  'usage: status | register-owner-approved OWNER_UUID REVIEW_SHA '+dl31ReviewUsage);
  assert(process.env.DATABASE_URL,'DATABASE_URL required');
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const result = action === 'status' ? await dl31ReceiptStatus(db)
      : await registerDl31(db,owner,digest,now => prepareDl31OwnerReview(args,now));
    console.log(JSON.stringify(result,null,2));
  } finally { await db.destroy(); }
}
