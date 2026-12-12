import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase, sql} from '../../packages/db/dist/index.js';
import {parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {id, sha} from './exposure-ledger-core.mjs';
import {upcomingScheduleUrl} from './review-series-upcoming-stages.mjs';

const proposalSha256 = '5d6015e97563ed366f5ec40ec3c941c3896607b29c1e0b0735431bd5be2b55f0';
const packageSha256 = '51183190a4710947b1135167fe52dc1c6eb0f30aca21d1c30a0fc97b53c6bd1f';

async function registrationContext(receiptSha256) {
  assert(typeof receiptSha256 === 'string' && /^[a-f0-9]{64}$/.test(receiptSha256), 'expected_swiss_receipt_sha256');
  const bytes = await readFile(new URL('./player-hero-dl30-swiss-proposal.json', import.meta.url));
  assert.equal(sha(bytes), proposalSha256, 'swiss_proposal_changed');
  const {scope,window} = JSON.parse(bytes);
  return {excludedLeagueIds:scope.excludedLeagueIds,result:{receiptSha256, observedAt:null, window, request:null,
    collectionPerformed:false, outcomeCollectionAllowed:false, evaluationAllowed:false, activationAllowed:false}};
}

function verifiedSwissScope(context,observedAt,registeredAt,rawEvidence) {
  const {result,excludedLeagueIds}=context;
  assert.equal(sha(rawEvidence),result.receiptSha256,'swiss_receipt_digest_mismatch');
  const evidence=parseBindingEvidenceJson(rawEvidence);
  assert.equal(evidence.format,'dl30-swiss-receipt-input-v1','unexpected_swiss_receipt');
  assert.equal(evidence.proposalSha256,proposalSha256,'swiss_receipt_proposal_mismatch');
  assert.equal(evidence.packageSha256,packageSha256,'swiss_receipt_package_mismatch');
  assert(registeredAt < result.window.decisionDeadline && registeredAt < evidence.firstSeriesStartLowerBound &&
    registeredAt <= observedAt,'invalid_swiss_receipt_clock');
  const {openDotaLeagueId,pandaScoreEditionId,stages}=evidence.binding;
  assert(!excludedLeagueIds.includes(id(openDotaLeagueId)),'swiss_receipt_uses_excluded_league');
  id(pandaScoreEditionId);
  return {...result,observedAt,registeredAt,openDotaLeagueId,pandaScoreEditionId,stages,
    firstSeriesStartLowerBound:evidence.firstSeriesStartLowerBound,status:'swiss_scope_registered'};
}

export async function replayRegisteredSwissScope({receiptSha256,observedAt,registeredAt,receiptEvidence}) {
  assert([observedAt,registeredAt].every(value=>typeof value==='string' &&
    new Date(value).toISOString()===value),'invalid_swiss_replay_clock');
  return verifiedSwissScope(await registrationContext(receiptSha256),observedAt,registeredAt,receiptEvidence);
}

export async function readRegisteredSwissScope(db, receiptSha256, {includeEvidence=false}={}) {
  const context=await registrationContext(receiptSha256);
  const {result}=context;
  let row;
  try {
    const {rows} = await sql`SELECT conditional_real_registration_clock() AS checked_at,
        p.evidence, r.observed_at AS registered_at
      FROM (SELECT true AS singleton) input
      LEFT JOIN (
        dl30_swiss_receipts r JOIN dl30_swiss_plans p USING (digest)
        JOIN dl30_protocol_choice c ON c.singleton AND c.protocol='swiss_stage'
          AND c.owner_user_id=p.owner_id AND c.proposal_sha256=${proposalSha256}
        JOIN app_users u ON u.id=p.owner_id AND u.is_active AND u.account_role='owner'
      ) ON r.singleton=input.singleton AND r.digest=${receiptSha256}`.execute(db);
    [row] = rows;
  } catch (error) {
    if (error.code === '42P01') return {...result,status:'swiss_registration_schema_required'};
    throw error;
  }
  result.observedAt = row.checked_at.toISOString();
  if (!row.registered_at) return {...result,status:'swiss_registration_receipt_required'};
  const scope=verifiedSwissScope(context,result.observedAt,row.registered_at.toISOString(),row.evidence);
  return includeEvidence ? {...scope,receiptEvidence:row.evidence} : scope;
}

export async function inspectSwissCollection(db, receiptSha256, stageId) {
  id(stageId);
  const {stages,...scope} = await readRegisteredSwissScope(db,receiptSha256);
  const result = {...scope,stageId};
  if (!stages) return result;
  const stage = stages.find(item => item.id === stageId);
  if (!stage) return {...result,status:'swiss_stage_outside_receipt'};
  const stageBinding = {round:stage.round, perSeriesRoundEvidenceRequired:stage.round === null};
  if (result.observedAt < scope.window.fromInclusive || result.observedAt >= scope.window.untilExclusive) {
    return {...result,...stageBinding,status:'swiss_collection_window_closed'};
  }
  return {...result,...stageBinding,status:'swiss_schedule_request_ready',request:{
    method:'GET', mode:'upcoming_schedule_metadata', url:upcomingScheduleUrl(scope.pandaScoreEditionId,stageId).href,
  }};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [receipt,stage,...extra] = process.argv.slice(2);
  assert(receipt && stage && !extra.length && process.env.DATABASE_URL,
    'usage: inspect-dl30-swiss-collection.mjs SWISS_RECEIPT_SHA256 PANDASCORE_STAGE_ID');
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    console.log(JSON.stringify(await inspectSwissCollection(db,receipt,stage),null,2));
  } finally {
    await db.destroy();
  }
}
