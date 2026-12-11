import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {readAccountEvidence} from '../../packages/db/dist/identity-repository.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {compileDl31SourceRuntime} from './build-dl31-source-archive.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {sha} from './exposure-ledger-core.mjs';
import proposal from './player-hero-dl31-main-event-proposal.json' with {type:'json'};

const root = fileURLToPath(new URL('../../',import.meta.url));
const serialize = value=>Buffer.from(JSON.stringify(value)+'\n');
const limit = 32*1024*1024;
const cutoffAt = recordedAt=>recordedAt<proposal.window.fromInclusive ? recordedAt : proposal.window.fromInclusive;

async function readSnapshot(tx) {
  const {rows:[clock]} = await sql`SELECT date_trunc('milliseconds',transaction_timestamp()) AS at,
    revision::text AS "identityRevision" FROM identity_registry_state WHERE singleton`.execute(tx);
  const recordedAt = clock.at.toISOString(), cutoff = cutoffAt(recordedAt);
  const {rows:[league]} = await sql`SELECT id::text, payload_sha256, fetched_at, source_payload
    FROM provider_reference_snapshots WHERE provider='opendota' AND endpoint='/leagues'
    AND fetched_at<=${recordedAt} ORDER BY fetched_at DESC,id::bigint DESC LIMIT 1`.execute(tx);
  assert(league,'dl31_history_leagues_missing');
  const {rows:teams} = await sql`SELECT opendota_team_id::text AS "nativeId", id::text AS "canonicalId"
    FROM teams WHERE opendota_team_id>0 ORDER BY teams.id`.execute(tx);
  const {rows:accounts} = await sql`SELECT external_account_id FROM player_account_evidence
    UNION SELECT external_account_id FROM player_external_accounts WHERE provider IN ('opendota','stratz')`.execute(tx);
  const identities = (await readAccountEvidence(tx,accounts.map(r=>r.external_account_id)
    .filter(id=>/^[1-9]\d{0,9}$/.test(id) && BigInt(id)<=4294967295n)))
    .filter(row=>row.fetchedAt<=recordedAt && (!row.knownAt || row.knownAt<=recordedAt))
    .sort((a,b)=>a.observationId.localeCompare(b.observationId));
  const {rows:outcomes} = await sql`SELECT verify_training_outcome(id,${recordedAt}::timestamptz,'radiant') AS outcome
    FROM matches WHERE is_pro IS TRUE AND duration_seconds>0 AND started_at<${cutoff}::timestamptz
    AND started_at+make_interval(secs=>duration_seconds)<${cutoff}::timestamptz ORDER BY id`.execute(tx);
  const ids = outcomes.filter(r=>r.outcome.status==='verified').map(r=>r.outcome.outcomeReceiptId);
  const {rows:sources} = await sql`SELECT id::text AS "receiptId",provider_match_id AS "matchId",
    canonical_match_id::text AS "canonicalId",payload_sha256 AS "originalPayloadSha256",
    adapter_version AS "adapterVersion", fetched_at AS "fetchedAt",source_payload
    FROM provider_ingest_receipts WHERE id=ANY(${ids}::bigint[]) AND provider='opendota' ORDER BY canonical_match_id`.execute(tx);
  return {recordedAt,identityRevision:clock.identityRevision,league,teams,identities,outcomes:outcomes.map(r=>r.outcome),sources};
}

export function evidenceMatches(row,outcome,cutoff) {
  if (!row.history || !row.heroHistory || !row.label || !row.target) return false;
  const {receipt,target,history,label} = row;
  return outcome.status==='verified' && outcome.matchId===row.matchId &&
    outcome.teamAId===target.radiantTeamId && outcome.teamBId===target.direTeamId &&
    outcome.teamAWon===(label.teamASide==='radiant'?history.teamAWon:!history.teamAWon) &&
    history.startedAtUs===String(BigInt(Date.parse(outcome.startedAt))*1000n) &&
    history.completedAtUs===String(BigInt(Date.parse(outcome.completedAt))*1000n) &&
    outcome.startedAt<cutoff && outcome.completedAt<cutoff &&
    receipt.receiptId===outcome.outcomeReceiptId && receipt.receiptId===outcome.sourceEvidence.receiptId &&
    receipt.originalPayloadSha256===outcome.sourceEvidence.payloadSha256 &&
    receipt.adapterVersion===outcome.sourceEvidence.adapterVersion && receipt.fetchedAt===outcome.sourceEvidence.receiptFetchedAt;
}

export function storedMatchReceipt({canonicalId,source_payload,fetchedAt,...r}) {
  assert.equal(canonicalId,r.matchId,'dl31_history_native_id_mismatch');
  const body = JSON.stringify(source_payload);
  return {...r,rawBody:body,bodySha256:sha(body),fetchedAt:fetchedAt.toISOString(),endpoint:'/matches/'+r.matchId,kind:'stored_projection'};
}

async function prepare(snapshot) {
  const {inspectConditionalSources} = await import('./conditional-future-source-binding.mjs');
  const {recordedAt,league,teams,identities,outcomes,sources} = snapshot;
  const rawBody = JSON.stringify(league.source_payload);
  const leagues = {rawBody,bodySha256:sha(rawBody),fetchedAt:league.fetched_at.toISOString()};
  const receipts = sources.map(storedMatchReceipt);
  const basis = {recordedAt,identityRevision:snapshot.identityRevision,warmupFromAtUs:'0',
    cutoff:cutoffAt(recordedAt),leagueReceiptId:league.id,leagueOriginalSha256:league.payload_sha256,
    leagueProjectionSha256:leagues.bodySha256,identitiesSha256:sha(serialize(identities)),teamsSha256:sha(serialize(teams)),
    outcomesSha256:sha(serialize(outcomes)),receiptIndexSha256:sha(serialize(receipts.map(r=>[r.receiptId,r.bodySha256])))};
  const archive = {format:'conditional-source-archive-v1',syntheticOnly:false,recordedAt,
    provenance:{kind:'pinned_local_export',sourceSha256:sha(serialize(basis))},targetMapIds:[],historyMapIds:[],
    identities,teams,leagues,receipts};
  const verified = new Map(outcomes.filter(o=>o.status==='verified').map(o=>[o.matchId,o]));
  assert.equal(verified.size,receipts.length,'dl31_history_verified_receipt_missing');
  const excluded = outcomes.filter(o=>o.status!=='verified').map(o=>({matchId:o.matchId,reasons:o.reasons}));
  const accepted = [];
  for (const row of inspectConditionalSources(archive).rows) {
    if (row.reasons.length) excluded.push({matchId:row.matchId,reasons:row.reasons});
    else if (!evidenceMatches(row,verified.get(row.matchId),basis.cutoff)) excluded.push({matchId:row.matchId,reasons:['DL31_HISTORY_EVIDENCE_MISMATCH']});
    else accepted.push(row.receipt);
  }
  archive.receipts = accepted;
  archive.historyMapIds = accepted.map(r=>r.matchId);
  assert(accepted.length>0,'dl31_history_no_verified_maps');
  assert.equal(accepted.length+excluded.length,outcomes.length,'dl31_history_count_mismatch');
  const archiveBytes = serialize(archive);
  assert(archiveBytes.length<=limit,'dl31_history_size_exceeded');
  return {archiveBytes,manifest:{format:'dl31-pc2-history-manifest-v1',basis,candidates:outcomes.length,
    historyMaps:accepted.length,excluded,archiveSha256:sha(archiveBytes)}};
}

async function verify(dir,digest) {
  assert(/^[a-f0-9]{64}$/.test(digest),'dl31_history_manifest_sha_required');
  const {data:m} = await bounded(join(dir,'manifest.json'),4*1024*1024,digest);
  assert.equal(m.format,'dl31-pc2-history-manifest-v1');
  const {data:a} = await bounded(join(dir,'history.json'),limit,m.archiveSha256);
  const {inspectConditionalSources} = await import('./conditional-future-source-binding.mjs');
  const {rows} = inspectConditionalSources(a);
  assert(!a.syntheticOnly && a.targetMapIds.length===0 && a.recordedAt===m.basis.recordedAt);
  assert.equal(sha(serialize(m.basis)),a.provenance.sourceSha256);
  assert.equal(m.basis.cutoff,cutoffAt(a.recordedAt));
  assert.deepEqual(rows.map(row=>row.matchId),a.historyMapIds);
  assert(rows.every(row=>row.history && row.heroHistory && BigInt(row.history.completedAtUs)<BigInt(Date.parse(m.basis.cutoff))*1000n));
  assert.equal(rows.length,m.historyMaps);
  assert.equal(rows.length+m.excluded.length,m.candidates);
  return {directory:dir,manifestSha256:digest,historySha256:m.archiveSha256,candidates:m.candidates,historyMaps:rows.length,excluded:m.excluded.length};
}

async function main() {
  const [mode,...args] = process.argv.slice(2);
  assert(mode==='export'?args.length===0:mode==='verify' && args.length===2,'dl31_history_arguments_required');
  compileDl31SourceRuntime();
  if (mode==='verify') return verify(resolve(args[0]),args[1]);
  assert(process.env.DATABASE_URL,'dl31_database_url_required');
  const db = createDatabase(process.env.DATABASE_URL);
  let snapshot;
  try { snapshot = await db.transaction().setIsolationLevel('repeatable read').execute(readSnapshot); }
  finally { await db.destroy(); }
  const {archiveBytes,manifest} = await prepare(snapshot);
  const dir = await mkdtemp(join(root,'.tools','dl31-pc2-history-'));
  await publishArchiveBytes(join(dir,'history.json'),archiveBytes);
  const bytes = serialize(manifest);
  await publishArchiveBytes(join(dir,'manifest.json'),bytes);
  return verify(dir,sha(bytes));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try { console.log(JSON.stringify(await main(),null,2)); }
  catch (error) {
    const message = error?.message;
    console.error(JSON.stringify({status:'dl31_history_blocked',
      reason:typeof message==='string' && /^[a-z0-9_]+$/.test(message)?message:(error?.code ?? error?.name ?? 'export_failed')}));
    process.exitCode = 1;
  }
}
