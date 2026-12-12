import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {link,mkdir,readFile,unlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {configuredScheduleAuthority,createDatabase,PandaScoreQuotaRepository,sql,withScheduleAuthority} from '../../packages/db/dist/index.js';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/opendota/client.js';
import {DurablePandaScoreBudget} from '../../apps/api/dist/modules/upcoming/service.js';
import {bounded} from '../../scripts/lib/evaluation-discovery-files.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {readScheduleBody} from './collect-series-upcoming-stages.mjs';
import {parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {freezeSwissReplayScope,replaySwissScheduleScope,reviewSwissScheduleArchive} from './review-dl30-swiss-schedule-archive.mjs';
import {finalPageMeetingId,reconcileSwissPlayedMaps,swissFinalPageUrl} from './review-dl30-swiss-played-maps.mjs';
import {readSwissReplayScope,swissFinalArchiveFormat,swissFinalArchiveRegistry,swissReplayScopeFile} from './swiss-final-archive-registry.mjs';

const jsonBytes = value => Buffer.from(JSON.stringify(value,null,2)+'\n');
const initialRegistrySlot=sha('dl30-swiss-final-initial');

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

export async function capturePandaFinalPages(scope,directory,options,{format,verify,scopeBinding={},refresh}) {
  const {receiptSha256} = scope;
  const suffix = refresh ? '-after-'+refresh.parentManifestSha256 : '';
  const lineage = refresh ? {parentManifestSha256:refresh.parentManifestSha256,refetchedStageIds:refresh.refetchedStageIds} : {};
  const header = {format,receiptSha256,...lineage};
  function verifyLineage(manifest) {
    if (refresh) {
      assert.equal(manifest.parentManifestSha256,lineage.parentManifestSha256,'swiss_final_parent_mismatch');
      assert.deepEqual(manifest.refetchedStageIds,lineage.refetchedStageIds,'swiss_final_refresh_stages_changed');
    }
  }
  await mkdir(directory,{recursive:true});
  await publish(join(directory,'scope.json'),jsonBytes({receiptSha256,stages:scope.stages,...scopeBinding}));
  const output = join(directory,'manifest'+suffix+'.json');
  const loadBody = key => readFile(join(directory,key+'.json'));
  const completed = await readOptional(output);
  if (completed) {
    const saved = parseBindingEvidenceJson(completed.toString('utf8'));
    verifyLineage(saved);
    const reviewed = await verify(saved,loadBody);
    assert(!reviewed.missingStages.length,'swiss_final_stages_missing');
    for (const [stageId,pages] of refresh?.inheritedPages ?? []) {
      assert.deepEqual(saved.pages.filter(page=>page.stageId===stageId),pages,'swiss_final_inherited_stage_changed');
    }
    return {manifestPath:output,manifestSha256:sha(completed),...lineage};
  }
  const manifest = {...header,pages:[]};
  for (const stage of scope.stages) {
    const checkpoint = join(directory,'stage-'+stage.id+suffix+'.json');
    const saved = await readOptional(checkpoint);
    const inherited = refresh?.inheritedPages.get(stage.id);
    let pages = [];
    if (saved) {
      const partial = parseBindingEvidenceJson(saved.toString('utf8'));
      assert(partial.receiptSha256 === receiptSha256 && partial.format === format,'swiss_final_checkpoint_scope');
      verifyLineage(partial);
      pages = partial.pages;
      if (inherited) assert.deepEqual(pages,inherited,'swiss_final_inherited_stage_changed');
    } else if (inherited) {
      pages = inherited;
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
    const partial = {...header,pages};
    const reviewed = await verify(partial,loadBody);
    assert.deepEqual(reviewed.checkedStages,[stage.id],'swiss_final_checkpoint_stage');
    if (!saved) await publish(checkpoint,jsonBytes(partial));
    manifest.pages.push(...pages);
  }
  const reviewed = await verify(manifest,loadBody);
  assert(!reviewed.missingStages.length,'swiss_final_stages_missing');
  const bytes = jsonBytes(manifest);
  await publish(output,bytes);
  return {manifestPath:output,manifestSha256:sha(bytes),...lineage};
}

function verifyRefreshReference(reference) {
  const {manifestName,manifestSha256}=reference;
  assert(/^manifest(?:-after-[a-f0-9]{64})?\.json$/.test(manifestName) &&
    /^[a-f0-9]{64}$/.test(manifestSha256),'swiss_final_parent_reference');
}

async function prepareSwissRefresh(scope,directory,reference,verify) {
  const {manifestName,manifestSha256}=reference;
  const manifestPath=join(directory,manifestName);
  const {bytes}=await bounded(manifestPath,1048576,manifestSha256);
  const parent=parseBindingEvidenceJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  const report=await verify(parent,key=>readFile(join(directory,key+'.json')));
  assert(!report.missingStages.length,'swiss_final_parent_incomplete');

  const pending=new Set(report.meetings.filter(row=>['not_started','running','postponed'].includes(row.providerStatus))
    .map(row=>row.stageId));
  const missing=new Set(report.missingFromFinalPages);
  for (const meeting of scope.matches) {
    if (missing.has(meeting.matchId)) for (const observation of meeting.observations) pending.add(observation.stageId);
  }
  if (!pending.size) return {current:{manifestPath,manifestSha256}};
  const refetchedStageIds=scope.stages.filter(stage=>pending.has(stage.id)).map(stage=>stage.id);
  const inheritedPages=Map.groupBy(parent.pages.filter(page=>!pending.has(page.stageId)),page=>page.stageId);
  return {refresh:{parentManifestSha256:manifestSha256,refetchedStageIds,inheritedPages}};
}

function finalWindowStatus(scope) {
  if (!scope) return 'swiss_final_replay_scope_pending';
  if (scope.status!=='swiss_schedule_archive_reviewed') return scope.status;
  if (scope.observedAt<scope.window.untilExclusive) return 'swiss_stage_window_still_open';
  return null;
}

async function restoreSwissFinalArchive(receiptSha256,directory,registry,parent,readScope) {
  const digest=await registry.find(receiptSha256,parent);
  if (!digest) return null;
  const loadPage=async key=>{
    const path=join(directory,key+'.json');
    const existing=await readOptional(path);
    if (existing) {
      assert.equal(sha(existing),key,'swiss_final_cached_page_changed');
      return existing;
    }
    const page=await registry.read(key);
    assert.equal(sha(page),key,'swiss_final_registry_artifact_changed');
    await mkdir(directory,{recursive:true});
    await publish(path,page);
    return page;
  };
  const replay=registry.mode==='restore' ? await readSwissReplayScope(registry,receiptSha256,digest,loadPage) : null;
  const scope=replay?.scope ?? await readScope?.(receiptSha256);
  const status=finalWindowStatus(scope);
  if (status) return {status,evaluationAllowed:false};
  assert.equal(scope.receiptSha256,receiptSha256,'swiss_final_receipt_changed');
  const bytes=await registry.read(digest);
  assert.equal(sha(bytes),digest,'swiss_final_registry_artifact_changed');
  const manifest=parseBindingEvidenceJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  assert.equal(manifest.parentManifestSha256??null,parent,'swiss_final_registry_manifest_parent');
  const reviewed=await reconcileSwissPlayedMaps(scope,manifest,loadPage);
  assert(!reviewed.missingStages.length,'swiss_final_registry_stages_missing');
  await mkdir(directory,{recursive:true});
  await publish(join(directory,'scope.json'),jsonBytes({receiptSha256:scope.receiptSha256,stages:scope.stages}));
  if (replay) await publish(join(directory,swissReplayScopeFile(scope.replayScopeSha256)),replay.bytes);
  const manifestPath=join(directory,parent ? 'manifest-after-'+parent+'.json' : 'manifest.json');
  await publish(manifestPath,bytes);
  return {status:'swiss_final_archive_restored',manifestPath,manifestSha256:digest,
    ...(scope.replayScopeSha256 && {replayScopeSha256:scope.replayScopeSha256}),evaluationAllowed:false};
}

async function publishSwissFinalArchive(receipt,parent,directory,result,options) {
  const {registry,readReplayEvidence}=options;
  const {manifestPath,manifestSha256}=result;
  const {bytes}=await bounded(manifestPath,1048576,manifestSha256);
  const loadBody=key=>readFile(join(directory,key+'.json'));
  let replay;
  if (readReplayEvidence && !await registry.findReplay(manifestSha256)) {
    replay=await readReplayEvidence(receipt,manifestSha256);
    const scope=await replaySwissScheduleScope(replay.evidence,receipt,manifestSha256,key=>replay.bodies.get(key));
    const manifest=parseBindingEvidenceJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    const report=await reconcileSwissPlayedMaps(scope,manifest,loadBody);
    assert(!report.missingStages.length,'swiss_replay_scope_missing_stages');
  }
  await registry.publish(receipt,parent,manifestSha256,bytes,loadBody,replay);
}

export async function withSwissFinalRefreshSlot(db,receiptSha256,parentManifestSha256,action) {
  assert([receiptSha256,parentManifestSha256].every(value=>/^[a-f0-9]{64}$/.test(value)),
    'swiss_final_refresh_lock_scope');
  const key='dl30-swiss-final-refresh:'+receiptSha256+':'+parentManifestSha256;
  const acquire=authority=>authority.transaction().execute(async tx=>{
    // The quota uses its own connection and survives a failed or interrupted capture.
    const {rows:[lock]}=await sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key},0)) AS held`.execute(tx);
    if (!lock.held) return {status:'swiss_final_archive_busy',parentManifestSha256,evaluationAllowed:false};
    return action();
  });
  const authorityUrl=configuredScheduleAuthority(db);
  return authorityUrl ? withScheduleAuthority(authorityUrl,acquire) : acquire(db);
}

export async function captureSwissFinalPages(receiptSha256,directory,options) {
  const {registry,refreshFrom}=options;
  if (refreshFrom) verifyRefreshReference(refreshFrom);
  const parent=refreshFrom?.manifestSha256??null;
  if (registry?.mode==='restore') {
    const restored=await restoreSwissFinalArchive(receiptSha256,directory,registry,parent,options.readScope);
    return restored??{status:'swiss_final_archive_registry_pending',evaluationAllowed:false};
  }
  const scope=await options.readScope(receiptSha256);
  const status=finalWindowStatus(scope);
  if (status) return {status,evaluationAllowed:false};
  assert.equal(scope.receiptSha256,receiptSha256,'swiss_final_receipt_changed');
  const verify=async (manifest,loadBody)=>reconcileSwissPlayedMaps(await options.readScope(receiptSha256),manifest,loadBody);
  const capture=async()=>{
    if (registry) {
      const restored=await restoreSwissFinalArchive(receiptSha256,directory,registry,parent,()=>options.readScope(receiptSha256));
      if (restored) {
        if (restored.manifestSha256 && options.readReplayEvidence)
          await publishSwissFinalArchive(receiptSha256,parent,directory,restored,options);
        return restored;
      }
    }
    const preparation=refreshFrom ? await prepareSwissRefresh(scope,directory,refreshFrom,verify) : {};
    if (preparation.current) return {status:'swiss_final_archive_current',...preparation.current,evaluationAllowed:false};
    const result = await capturePandaFinalPages(scope,directory,options,{
      format:swissFinalArchiveFormat,verify,refresh:preparation.refresh
    });
    if (registry) await publishSwissFinalArchive(receiptSha256,parent,directory,result,options);
    return {status:'swiss_final_archive_verified',...result,evaluationAllowed:false};
  };
  if (!parent && !registry) return capture();
  return options.withRefreshSlot(parent??initialRegistrySlot,capture);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [receipt,directory,...extra] = process.argv.slice(2);
  const mode=extra.at(-1)==='--from-registry' ? 'restore' : extra.at(-1)==='--share-registry' ? 'share' : null;
  if (mode) extra.pop();
  assert(receipt && directory && (!extra.length || (extra.length===3 && extra[0]==='--refresh-from')) &&
    (mode==='restore' || process.env.DATABASE_URL),
    'usage: capture-dl30-swiss-final-pages.mjs RECEIPT_SHA256 ARCHIVE_DIRECTORY [--refresh-from MANIFEST_NAME SHA256] [--from-registry|--share-registry]');
  if (mode) assert(process.env.RESEARCH_DATABASE_URL,'research_database_url_required');
  const db = process.env.DATABASE_URL ? createDatabase(process.env.DATABASE_URL) : null;
  const registryDb=mode ? createDatabase(process.env.RESEARCH_DATABASE_URL) : null;
  try {
    const result = await captureSwissFinalPages(receipt,directory,{
      readScope:db ? digest=>reviewSwissScheduleArchive(db,digest) : undefined,
      readReplayEvidence:mode==='share' ? (receipt,digest)=>freezeSwissReplayScope(db,receipt,digest) : undefined,
      readTime:async () => {
        const {rows:[row]} = await sql`SELECT conditional_real_registration_clock() AS fetched_at`.execute(db);
        return row.fetched_at.toISOString();
      },
      budget:db ? new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db)) : undefined,fetcher:globalThis.fetch,
      apiToken:process.env.PANDASCORE_API_TOKEN,
      refreshFrom:extra.length ? {manifestName:extra[1],manifestSha256:extra[2]} : undefined,
      withRefreshSlot:(parent,action)=>withSwissFinalRefreshSlot(db,receipt,parent,action),
      registry:registryDb ? swissFinalArchiveRegistry(registryDb,mode) : undefined
    });
    console.log(JSON.stringify(result,null,2));
  } finally { await Promise.all([db?.destroy(),registryDb?.destroy()]); }
}
