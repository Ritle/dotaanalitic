import assert from 'node:assert/strict';
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {realpath} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {compileDl31SourceRuntime} from './build-dl31-source-archive.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {storedMatchReceipt} from './export-dl31-history.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {enrolledSeries,verifyDl30ReviewTime} from './prepare-dl30-h2-enrollment.mjs';
import binding from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};

const limit = 32*1024*1024;
const root = fileURLToPath(new URL('../../',import.meta.url));

export async function exportInSnapshot(tx,membership,history,recordedAt,sourceSha256) {
  const {inspectConditionalSources} = await import('./conditional-future-source-binding.mjs');
  const groups = enrolledSeries(membership);
  const seriesIds = groups.map(group=>group.seriesId);
  const maps = groups.flatMap(group=>group.maps.map((map,i)=>({...map,seriesId:group.seriesId,position:i+1})));
  const {rows:prior} = inspectConditionalSources(history);
  assert(history.targetMapIds.length===0 && history.recordedAt<=recordedAt,'expected_history_only_snapshot');
  assert.deepEqual(prior.map(row=>row.matchId).sort(),[...history.historyMapIds].sort(),'history_receipts_mismatch');
  const targetSeries = new Set(seriesIds.map(id=>JSON.stringify(['opendota',id])));
  assert(prior.every(row=>row.history && !targetSeries.has(row.history.seriesKey)),'target_series_or_unverified_history');

  // Count siblings before matching receipts: an extra map without a requested receipt must also block the series.
  const {rows} = await sql`WITH siblings AS (
    SELECT m.*,s.provider_series_id,count(*) OVER (PARTITION BY s.provider_series_id)::int AS total
    FROM matches m JOIN series s ON s.id=m.series_id
    WHERE s.provider='opendota' AND s.provider_series_id=ANY(${seriesIds}::text[])
  )
  SELECT m.provider_series_id AS "seriesId",m.map_number AS position,m.total,l.opendota_league_id::text AS league,
    r.id::text AS "receiptId",r.provider_match_id AS "matchId",r.canonical_match_id::text AS "canonicalId",
    r.payload_sha256 AS "originalPayloadSha256",r.adapter_version AS "adapterVersion",r.fetched_at AS "fetchedAt",r.source_payload
  FROM siblings m JOIN leagues l ON l.id=m.league_id
  JOIN unnest(${maps.map(m=>m.matchId)}::bigint[],${maps.map(m=>m.receiptId)}::bigint[]) AS wanted(map_id,receipt_id)
    ON wanted.map_id=m.id
  JOIN provider_ingest_receipts r ON r.id=wanted.receipt_id AND r.canonical_match_id=m.id
  WHERE m.is_pro IS TRUE AND r.provider='opendota' AND r.status IN ('accepted','partial')
    AND r.fetched_at<=${recordedAt}::timestamptz AND r.source_payload->>'radiant_win'=m.radiant_win::text
    AND m.duration_seconds>0 AND m.started_at+make_interval(secs=>m.duration_seconds)<=r.fetched_at
    AND r.source_payload->>'duration'=m.duration_seconds::text
    AND to_timestamp((r.source_payload->>'start_time')::bigint)=m.started_at`.execute(tx);
  assert.equal(rows.length,maps.length,'dl30_receipt_or_verified_map_missing');
  const byId = new Map(rows.map(row=>[row.matchId,row]));
  const sizes = new Map(groups.map(group=>[group.seriesId,group.maps.length]));
  const targets = maps.map(map=>{
    const row = byId.get(map.matchId);
    assert(row && row.seriesId===map.seriesId && row.position===map.position && row.receiptId===map.receiptId &&
      row.total===sizes.get(map.seriesId),'dl30_series_members_changed');
    const {seriesId,position,total,league,...source} = row;
    const body = source.source_payload;
    assert((history.syntheticOnly || league===binding.league) && String(body.leagueid)===league &&
      String(body.match_id)===map.matchId && String(body.series_id)===seriesId,'dl30_native_source_mismatch');
    return storedMatchReceipt(source);
  });
  const archive = {...history,recordedAt,provenance:{...history.provenance,sourceSha256},
    targetMapIds:maps.map(map=>map.matchId),receipts:[...history.receipts,...targets]};
  inspectConditionalSources(archive);
  return archive;
}

export async function exportArchiveFiles(args) {
  const [membershipPath,membershipSha,historyPath,historySha,recordedAt,destination] = args;
  assert(args.length===6 && [membershipSha,historySha].every(s=>/^[a-f0-9]{64}$/.test(s)),'expected_pinned_inputs');
  assert.equal(new Date(recordedAt).toISOString(),recordedAt,'expected_utc_milliseconds');
  const {data:membership} = await bounded(membershipPath,1024*1024,membershipSha);
  verifyDl30ReviewTime(membership,recordedAt);
  const {data:history} = await bounded(historyPath,limit,historySha);
  assert(history.syntheticOnly===false && process.env.DATABASE_URL,'expected_application_db_and_real_history');
  const output = join(await realpath(dirname(resolve(destination))),basename(destination));
  const rel = relative(await realpath(join(root,'.tools')),output);
  assert(rel && !rel.startsWith('..') && !isAbsolute(rel),'expected_private_output');
  compileDl31SourceRuntime();
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const basis = {membershipSha,historySha,recordedAt};
    const archive = await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const {rows:[clock]} = await sql`SELECT transaction_timestamp()>=${recordedAt}::timestamptz AS ready`.execute(tx);
      assert(clock.ready,'future_db_snapshot');
      return exportInSnapshot(tx,membership,history,recordedAt,sha(JSON.stringify(basis)));
    });
    const bytes = Buffer.from(JSON.stringify(archive)+'\n');
    assert(bytes.length<=limit,'archive_too_large');
    await publishArchiveBytes(output,bytes);
    return {...basis,output,sha256:sha(bytes),maps:archive.targetMapIds.length};
  } finally { await db.destroy(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  exportArchiveFiles(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result))).catch(error=>{
    console.error(/^[a-z_0-9]+$/.test(error.message)?error.message:'dl30_archive_export_failed');
    process.exitCode=1;
  });
}
