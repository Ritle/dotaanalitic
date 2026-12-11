import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {registrationDigest} from './conditional-registration.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {prepareUnrevealedCohort} from './prepare-unrevealed-conditional-cohort.mjs';
import {verifyPcExposureReview} from './reconcile-dl30-pc-inventories.mjs';
import {readSharedExposure} from './shared-exposure.mjs';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const binding = z.object({reviewSha256:hash,codeManifestSha256:hash}).strict();
const requestSchema = z.object({
  format:z.literal('unrevealed-cohort-registration-v1'),
  cohortKey:z.string().regex(/^[a-z0-9][a-z0-9-]{0,95}$/),
  pcReports:z.object({pc1:hash,pc2:hash}).strict(),
  registryRevisions:z.array(hash).min(1),
  models:z.object({bo3:binding.optional(),draft_lab_h2:binding.optional()}).strict(),
}).strict();

async function readArtifact(db,digest) {
  const {rows:[row]} = await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1',[digest]);
  assert(row && sha(row.body)===digest,'missing_or_changed_registry_artifact');
  return JSON.parse(row.body.toString('utf8'));
}

async function readReceipt(db,key) {
  const {rows:[row]} = await db.query(
    'SELECT * FROM public.research_cohort_receipts WHERE cohort_key=$1',[key]);
  if (!row) return null;
  const report = await readArtifact(db,row.artifact_sha256);
  assert(report.request.cohortKey===key && registrationDigest(report.request)===row.request_sha256,
    'receipt_binding_mismatch');
  return {cohortKey:key,requestSha256:row.request_sha256,sha256:row.artifact_sha256,
    registeredAt:row.registered_at.toISOString(),report};
}

async function claimMembership(db,cohortKey,mode,rows) {
  const claims = [];
  for (const row of rows.filter(row=>row.decision==='conditional_candidate')) {
    if (row.meetingId) claims.push(['pandascore_meeting',row.meetingId]);
    if (row.seriesId) claims.push(['opendota_series',row.seriesId]);
    for (const mapId of row.mapIds) claims.push(['map',mapId]);
  }
  await db.query(`INSERT INTO public.research_cohort_claims(mode,namespace,external_id,cohort_key)
    SELECT $1, namespace, external_id, $2 FROM unnest($3::text[], $4::bigint[]) AS t(namespace,external_id)
    ORDER BY namespace,external_id`,[mode,cohortKey,claims.map(([ns])=>ns),claims.map(([,id])=>id)]);
}

export async function registerUnrevealedCohort(connectionString,input) {
  const request = requestSchema.parse(input);
  assert(connectionString,'RESEARCH_DATABASE_URL required');
  assert(Object.keys(request.models).length,'missing_model');
  assert.notEqual(request.pcReports.pc1,request.pcReports.pc2,'distinct_pc_reports_required');
  const requestSha256 = registrationDigest(request);
  const db = new pg.Client({connectionString,connectionTimeoutMillis:10000,statement_timeout:30000});
  await db.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['unrevealed-cohort:'+request.cohortKey]);
    const previous = await readReceipt(db,request.cohortKey);
    if (previous) {
      assert.equal(previous.requestSha256,requestSha256,'cohort_key_already_bound');
      await db.query('COMMIT');
      return previous;
    }

    // Includes writers using older clients. Once granted, the exposure set cannot
    // change between this read and the commit that makes the receipt visible.
    await db.query('SELECT public.lock_research_cohort_exposure()');
    const shared = await readSharedExposure(db);
    assert.deepEqual(shared.revisions,request.registryRevisions,'registry_revisions_changed');
    const pcs = [];
    for (const digest of [request.pcReports.pc1,request.pcReports.pc2]) {
      pcs.push(verifyPcExposureReview(await readArtifact(db,digest),digest,Date.parse(shared.observedAt)));
    }
    const inventories = [shared.inventory,...pcs.map(pc=>pc.inventory)];
    const cohorts = {};
    let selection;
    for (const mode of ['bo3','draft_lab_h2']) {
      const model = request.models[mode];
      if (!model) continue;
      const review = await readArtifact(db,model.reviewSha256);
      assert.equal(review.mode,mode,'review_mode_mismatch');
      const cohort = prepareUnrevealedCohort(review,inventories,shared.observedAt);
      assert(pcs.every(pc=>pc.evidence.capturedAt>=review.reviewedAt),'pc_inventory_predates_review');
      const common = {scope:cohort.scope,rows:cohort.rows,reviewedAt:review.reviewedAt,metadata:review.metadataSha256};
      if (selection) assert.deepEqual(common,selection,'paired_model_selection_differs');
      selection = common;
      const digests = [...new Set([review.metadataSha256,model.codeManifestSha256,
        review.candidateManifestSha256,review.evaluationPolicySha256])];
      const refs = await db.query('SELECT sha256 FROM public.research_artifacts WHERE sha256=ANY($1::text[])',[digests]);
      assert.equal(refs.rowCount,digests.length,'missing_frozen_input');
      // The meeting ID is common to both models, including series with unplayed maps.
      // A native-only row can be reviewed, but cannot yet rule out a second alias.
      cohorts[mode] = {draftFingerprint:cohort.fingerprint,membershipVerificationRequired:true,rows:cohort.rows.map(row=>
        row.decision==='conditional_candidate' && !row.meetingId
          ? {...row,decision:'awaiting_meeting_binding'} : row)};
    }

    const report = {format:'unrevealed-cohort-witness-v1',request,observedAt:shared.observedAt,
      cohorts,prospective:false,scoringAllowed:false,activationAllowed:false};
    const bytes = Buffer.from(JSON.stringify(report));
    const digest = sha(bytes);
    await db.query('INSERT INTO public.research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[digest,bytes]);
    await db.query('INSERT INTO public.research_cohort_receipts(cohort_key,request_sha256,artifact_sha256) VALUES($1,$2,$3)',
      [request.cohortKey,requestSha256,digest]);
    for (const [mode,cohort] of Object.entries(cohorts)) await claimMembership(db,request.cohortKey,mode,cohort.rows);
    const receipt = await readReceipt(db,request.cohortKey);
    await db.query('COMMIT');
    return receipt;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { await db.end(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [file,...rest] = process.argv.slice(2);
  assert(file && !rest.length,'usage: register-unrevealed-cohort REQUEST.json');
  const request = JSON.parse(await readFile(file,'utf8'));
  const {report,...receipt} = await registerUnrevealedCohort(process.env.RESEARCH_DATABASE_URL,request);
  console.log(JSON.stringify(receipt));
}
