import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {link,mkdir,readFile,unlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,PandaScoreQuotaRepository,sql} from '../../packages/db/dist/index.js';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/opendota/client.js';
import {DurablePandaScoreBudget} from '../../apps/api/dist/modules/upcoming/service.js';
import {sha} from './exposure-ledger-core.mjs';
import {readScheduleBody} from './collect-series-upcoming-stages.mjs';
import {parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {reviewSwissScheduleArchive} from './review-dl30-swiss-schedule-archive.mjs';
import {finalPageMeetingId,reconcileSwissPlayedMaps,swissFinalPageUrl} from './review-dl30-swiss-played-maps.mjs';

const jsonBytes = value => Buffer.from(JSON.stringify(value,null,2)+'\n');

async function readOptional(path) {
  try { return await readFile(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

// Publish complete bytes without replacing another run's evidence.
async function publish(path,bytes) {
  const temporary = path+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(temporary,bytes,{flag:'wx',flush:true,mode:0o600});
    try { await link(temporary,path); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      assert(bytes.equals(await readFile(path)),'swiss_final_archive_conflict');
    }
  } finally { await unlink(temporary).catch(error => {if (error.code !== 'ENOENT') throw error;}); }
}

export {publish as publishArchiveBytes,readOptional as readOptionalArchive};

function numericHeader(headers,key) {
  const raw = headers.get(key);
  assert(raw && /^(0|[1-9]\d{0,8})$/.test(raw),'invalid_'+key);
  return Number(raw);
}

async function fetchFinalPage(editionId,stageId,page,options) {
  const {budget,fetcher,readTime} = options;
  const token = options.apiToken?.trim();
  assert(token && /^[!-~]{1,4096}$/.test(token),'pandascore_credential_unavailable');
  const url = swissFinalPageUrl(stageId,page);
  await budget.beforeRequest();
  const response = await fetcher(url,{redirect:'error',credentials:'omit',signal:AbortSignal.timeout(18000),
    headers:{Authorization:'Bearer '+token,Accept:'application/json'}});
  try {
    const remaining = response.headers.get('x-rate-limit-remaining');
    await budget.observe(response.status,retryAfterMilliseconds(response.headers.get('retry-after'),Date.now()),
      remaining && /^\d{1,9}$/.test(remaining) ? Number(remaining) : null);
    assert.equal(response.status,200,'swiss_final_http_'+response.status);
    const total = numericHeader(response.headers,'x-total');
    const hasNext = /\brel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next\b)/i.test(response.headers.get('link') ?? '');
    assert(numericHeader(response.headers,'x-page') === page && numericHeader(response.headers,'x-per-page') === 100 &&
      page <= Math.max(1,Math.ceil(total/100)) && hasNext === (page*100 < total),'swiss_final_pagination_mismatch');
    const bytes = await readScheduleBody(response);
    assert(!bytes.includes(token),'pandascore_credential_echo');
    const rows = parseBindingEvidenceJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    assert(Array.isArray(rows) && rows.length === Math.min(100,total-(page-1)*100),'swiss_final_page_size');
    for (const row of rows) finalPageMeetingId(row,editionId,stageId);
    return {bytes,entry:{stageId,url:url.href,httpStatus:200,page,perPage:100,total,hasNext,
      bodySha256:sha(bytes),fetchedAt:await readTime()}};
  } finally { await response.body?.cancel().catch(() => undefined); }
}

export async function capturePandaFinalPages(scope,directory,options,{format,verify,scopeBinding={}}) {
  const {receiptSha256} = scope;
  await mkdir(directory,{recursive:true});
  await publish(join(directory,'scope.json'),jsonBytes({receiptSha256,stages:scope.stages,...scopeBinding}));
  const output = join(directory,'manifest.json');
  const loadBody = key => readFile(join(directory,key+'.json'));
  const completed = await readOptional(output);
  if (completed) {
    const reviewed = await verify(parseBindingEvidenceJson(completed.toString('utf8')),loadBody);
    assert(!reviewed.missingStages.length,'swiss_final_stages_missing');
    return {manifestPath:output,manifestSha256:sha(completed)};
  }
  const manifest = {format,receiptSha256,pages:[]};
  for (const stage of scope.stages) {
    const checkpoint = join(directory,'stage-'+stage.id+'.json');
    const saved = await readOptional(checkpoint);
    let pages = [];
    if (saved) {
      const partial = parseBindingEvidenceJson(saved.toString('utf8'));
      assert(partial.receiptSha256 === receiptSha256 && partial.format === format,'swiss_final_checkpoint_scope');
      pages = partial.pages;
    } else {
      let last = 1, expectedTotal;
      for (let page=1; page<=last; page++) {
        const {bytes,entry} = await fetchFinalPage(scope.pandaScoreEditionId,stage.id,page,options);
        if (page === 1) {
          expectedTotal = entry.total;
          last = Math.max(1,Math.ceil(expectedTotal/100));
          assert(last<=100,'pandascore_final_page_limit');
        }
        assert.equal(entry.total,expectedTotal,'swiss_final_total_changed');
        await publish(join(directory,entry.bodySha256+'.json'),bytes);
        pages.push(entry);
      }
    }
    const partial = {format,receiptSha256,pages};
    const reviewed = await verify(partial,loadBody);
    assert.deepEqual(reviewed.checkedStages,[stage.id],'swiss_final_checkpoint_stage');
    if (!saved) await publish(checkpoint,jsonBytes(partial));
    manifest.pages.push(...pages);
  }
  const reviewed = await verify(manifest,loadBody);
  assert(!reviewed.missingStages.length,'swiss_final_stages_missing');
  const bytes = jsonBytes(manifest);
  await publish(output,bytes);
  return {manifestPath:output,manifestSha256:sha(bytes)};
}

export async function captureSwissFinalPages(receiptSha256,directory,options) {
  const scope = await options.readScope(receiptSha256);
  if (scope.status !== 'swiss_schedule_archive_reviewed' || scope.observedAt < scope.window.untilExclusive)
    return {status:scope.status === 'swiss_schedule_archive_reviewed' ? 'swiss_stage_window_still_open' : scope.status,
      evaluationAllowed:false};
  assert.equal(scope.receiptSha256,receiptSha256,'swiss_final_receipt_changed');
  const result = await capturePandaFinalPages(scope,directory,options,{
    format:'dl30-swiss-final-pages-v1',
    verify:async (manifest,loadBody)=>reconcileSwissPlayedMaps(await options.readScope(receiptSha256),manifest,loadBody)
  });
  return {status:'swiss_final_archive_verified',...result,evaluationAllowed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [receipt,directory,...extra] = process.argv.slice(2);
  assert(receipt && directory && !extra.length && process.env.DATABASE_URL,
    'usage: capture-dl30-swiss-final-pages.mjs RECEIPT_SHA256 ARCHIVE_DIRECTORY');
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    const result = await captureSwissFinalPages(receipt,directory,{
      readScope:digest => reviewSwissScheduleArchive(db,digest),
      readTime:async () => {
        const {rows:[row]} = await sql`SELECT conditional_real_registration_clock() AS fetched_at`.execute(db);
        return row.fetched_at.toISOString();
      },
      budget:new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db)),fetcher:globalThis.fetch,
      apiToken:process.env.PANDASCORE_API_TOKEN,
    });
    console.log(JSON.stringify(result,null,2));
  } finally { await db.destroy(); }
}
