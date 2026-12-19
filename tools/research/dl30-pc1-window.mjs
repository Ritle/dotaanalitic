// Supplemental DL30 replay. A complete league window includes the excluded BO5 final.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {classifyLeague,LeaguesSchema} from '../../packages/ingestion/dist/index.js';
import {sha} from './exposure-ledger-core.mjs';
import {inputs,requireAuditDatabase} from './dl30-pc1-receipts.mjs';
import {storedMatchReceipt} from './export-dl31-history.mjs';
import {publishArchiveBytes} from './capture-dl30-swiss-final-pages.mjs';
import {compileDl31SourceRuntime} from './build-dl31-source-archive.mjs';

const root='.tools/dl30-receipt-audit/pc1/';
const encoded=value=>Buffer.from(JSON.stringify(value)+'\n');
const digest=value=>sha(encoded(value));
const source=async (name,expected)=>{
  const bytes=await readFile(root+name+'.json');
  assert.equal(sha(bytes),expected,'pc1_file_changed');
  return JSON.parse(bytes);
};

// No reinterpretation of any historical league, no artificial tier, no new targets.
export function windowReference(archive,observation) {
  const {source,rawBody}=observation;
  assert(source.provider==='opendota' && source.endpoint==='/leagues' && sha(rawBody)===source.payloadSha256 &&
    Date.parse(source.fetchedAt)<=Date.parse(archive.recordedAt),'invalid_league_receipt');
  const catalogue=ref=>new Map(LeaguesSchema.parse(JSON.parse(ref)).map(l=>[l.leagueid,l.tier]));
  const before=catalogue(archive.leagues.rawBody),after=catalogue(rawBody);
  assert(after.size===JSON.parse(rawBody).length && classifyLeague(after.get('20635'))===true,'missing_professional_league');
  const prior=new Set(archive.historyMapIds);
  for(const receipt of archive.receipts)if(prior.has(receipt.matchId)){
    const league=String(JSON.parse(receipt.rawBody).leagueid);
    assert(before.has(league) && before.get(league)===after.get(league),'history_tier_changed');
  }
  return {rawBody,bodySha256:source.payloadSha256,fetchedAt:source.fetchedAt};
}

export function addContext(input,archive,context,receipts,recordedAt,leagues) {
  const [entry]=input.registers,register=JSON.parse(entry.rawBody);
  assert(input.registers.length===1 && sha(entry.rawBody)===entry.bodySha256 && register.closed &&
    register.editionKey==='dreamleague-30-playoffs-h2-supplement' && register.series.length===7 &&
    context.seriesId==='1178900' && context.bestOf===5 && receipts.length===5,'unexpected_window');
  const mapIds=context.maps.map(m=>m.id);
  assert.deepEqual(receipts.map(r=>r.matchId),mapIds,'final_order_mismatch');
  assert.deepEqual(input.preparedTargetIds,archive.targetMapIds);
  assert(input.exposure.seriesKeys.includes(JSON.stringify(['opendota',context.seriesId])) &&
    mapIds.every(id=>input.exposure.mapIds.includes(id) && !archive.targetMapIds.includes(id) &&
      !archive.historyMapIds.includes(id)),'final_must_stay_excluded');
  const last=context.maps.at(-1).m;
  const completedAt=new Date((last.start_time+last.duration)*1000).toISOString();
  assert(completedAt<=entry.reviewedAt && completedAt<input.window.until,'final_not_closed');
  register.series.push({nativeSeriesId:context.seriesId,state:'finished',mapIds,completedAt});
  const rawBody=JSON.stringify(register);
  const proof=sha(JSON.stringify({parent:digest(archive),reference:leagues.bodySha256,
    final:receipts.map(r=>[r.receiptId,r.originalPayloadSha256,r.bodySha256]),recordedAt}));
  return {input:{...input,snapshotAt:recordedAt,registers:[{...entry,rawBody,bodySha256:sha(rawBody),
      evidenceRef:entry.evidenceRef+'/final:'+proof,reviewedAt:recordedAt}]},
    archive:{...archive,leagues,recordedAt,provenance:{...archive.provenance,sourceSha256:proof},
      receipts:[...archive.receipts,...receipts]}};
}

async function replay() {
  requireAuditDatabase(process.env.DATABASE_URL);
  const [dir,details,identity,recordedAt]=process.argv.slice(2);
  assert(new Date(recordedAt).toISOString()===recordedAt && Date.parse(recordedAt)<=Date.now(),'expected_snapshot_time');
  const {context,provider}=inputs(dir,details,identity);
  const archive=await source('targets','e3516c87840368f7454a73b0726763b13fb49fa2ffd7967a6a0a4fb105de238f');
  const input=await source('input','81cb9243fab3d552d9d8073687a91b42b401c9cb2123eb8fc1ee8e1668830651');
  assert(recordedAt>=input.snapshotAt,'invalid_clock');
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    const {rows}=await sql`SELECT m.id::text AS "canonicalId",r.provider_match_id AS "matchId",r.id::text AS "receiptId",
      r.payload_sha256 AS "originalPayloadSha256",r.adapter_version AS "adapterVersion",r.fetched_at AS "fetchedAt",r.source_payload
      FROM matches m JOIN series s ON s.id=m.series_id
      JOIN provider_ingest_receipts r ON r.canonical_match_id=m.id AND r.provider='opendota'
      AND r.id=(verify_training_outcome(m.id,${recordedAt}::timestamptz,'radiant')->>'outcomeReceiptId')::bigint
      WHERE m.is_pro IS TRUE AND s.provider='opendota' AND s.provider_series_id=${context.seriesId}
        AND s.best_of=5 AND r.fetched_at<=${recordedAt}::timestamptz ORDER BY m.map_number`.execute(db);
    const receipts=rows.map(storedMatchReceipt);
    assert.deepEqual(receipts.map(r=>r.originalPayloadSha256),context.maps.map(m=>m.protocol.sha256),'final_receipt_changed');
    const result=addContext(input,archive,context,receipts,recordedAt,windowReference(archive,provider.getLeagues()));
    compileDl31SourceRuntime();
    const {verifyConditionalEnrollment}=await import('./conditional-enrollment.mjs');
    const review=verifyConditionalEnrollment(result.input,result.archive);
    const eligible=review.rows.filter(r=>r.eligible).map(r=>r.matchId);
    assert.deepEqual(eligible.sort(),[...archive.targetMapIds].sort(),'target_coverage_changed');
    assert(review.denominatorComplete && review.verifiedProDenominator===22 && eligible.length===17,'incomplete_window');
    for(const [name,value] of Object.entries(result))
      await publishArchiveBytes(root+'window-'+name+'.json',encoded(value));
    console.log(JSON.stringify({recordedAt,denominator:review.verifiedProDenominator,eligible:eligible.length,
      inputSha:digest(result.input),archiveSha:digest(result.archive),scoringAllowed:false}));
  } finally {await db.destroy();}
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url)
  replay().catch(e=>{console.error(/^[a-z0-9_]+$/.test(e.message)?e.message:e.code??'dl30_window_failed',
    e.stack?.split('\n').find(line=>line.includes('dl30-pc1-window.mjs:'))?.match(/mjs:\d+:\d+/)?.[0]??'');
    process.exitCode=1;});
