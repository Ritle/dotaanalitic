import assert from 'node:assert/strict';
import {link, mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/opendota/client.js';
import {leagueMapOriginal, leagueRosterOriginal} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {sha} from './exposure-ledger-core.mjs';
import {findLeague, projectGraph, projectMap, summarizeTiming} from './bo3-live-timing-core.mjs';

const catalogueUrl = 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueInfoList/v001';
const planBytes = await readFile(new URL('./bo3-live-timing-plan.json', import.meta.url));
const plan = JSON.parse(planBytes);
const iso = ms => new Date(ms).toISOString();
const start = Date.parse(plan.windowStart), end = Date.parse(plan.windowEnd);
const slotMs = plan.intervalMinutes * 60_000;
const slots = (end - start) / slotMs;
const [action, directory, output, ...extra] = process.argv.slice(2);
assert(directory && !extra.length && ((action === 'poll' && !output) || (['report','report-final'].includes(action) && output)),
  'usage: bo3-live-timing.mjs poll JOURNAL | report JOURNAL NEW_REPORT | report-final JOURNAL FINAL_REPORT');
assert(Number.isInteger(slots) && slots > 0);

async function save(path, value) {
  await writeFile(join(directory,path), JSON.stringify(value) + '\n', {flag:'wx', flush:true});
}

async function readJournal(verifyBodies = false) {
  const names = await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const reservations = names.filter(name => /^slot-\d+\.json$/.test(name));
  const receipts = [];
  for (const name of reservations) {
    const row = JSON.parse(await readFile(join(directory,name),'utf8'));
    assert.equal(row.planSha256, sha(planBytes), 'registration or observation window changed');
  }
  for (const name of names.filter(name => /^receipt-\d+-\d+\.json$/.test(name)).sort()) {
    const receipt = JSON.parse(await readFile(join(directory,name),'utf8'));
    if (verifyBodies && receipt.bodySha256) {
      assert.match(receipt.bodySha256,/^[a-f0-9]{64}$/u);
      const body = await readFile(join(directory,receipt.bodySha256+'.body'));
      assert.equal(sha(body),receipt.bodySha256);
      if (!receipt.error) {
        const projected = projectReceipt(body,receipt);
        const legacyGraph = receipt.kind === 'graph' && receipt.value.every(row => !Object.hasOwn(row,'markedIncomplete'));
        const expected = legacyGraph ? projected.map(({markedIncomplete,...row}) => row) : projected;
        assert.deepEqual(expected,receipt.value,'receipt projection changed');
        receipt.value = projected;
      }
    }
    receipts.push(receipt);
  }
  const attempts = names.filter(name => /^attempt-\d+-\d+\.json$/.test(name));
  return {reservations, receipts, attempts};
}

function projectReceipt(bytes, row) {
  if (row.kind === 'catalogue') return findLeague(JSON.parse(bytes),plan);
  const url = new URL(row.url);
  const league = url.searchParams.get('league_id');
  if (row.kind === 'map') return projectMap(bytes,row,league,url.searchParams.get('match_id'));
  assert.equal(row.kind,'graph');
  return projectGraph(bytes,{url:row.url,fetchedAt:row.fetchedAt,status:row.httpStatus,sha256:row.bodySha256,file:'graph'});
}

async function archive(bytes) {
  const hash = sha(bytes);
  await writeFile(join(directory,hash+'.body'), bytes, {flag:'wx',flush:true}).catch(async error => {
    if (error.code !== 'EEXIST') throw error;
    assert.equal(sha(await readFile(join(directory,hash+'.body'))),hash);
  });
  return hash;
}

async function readBody(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    assert(size <= 4 * 1024 * 1024, 'response_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function poll() {
  const now = Date.now();
  if (now < start || now >= end) return now < start ? 'not_started' : 'window_closed';
  const slot = Math.floor((now - start) / slotMs);
  const deadline = start + (slot+1)*slotMs;
  await mkdir(directory, {recursive:true});
  const filename = 'slot-'+slot+'.json';
  try {
    await save(filename,{slot, reservedAt:iso(now), planSha256:sha(planBytes)});
  } catch (error) {
    if (error.code === 'EEXIST') return 'slot_already_reserved';
    throw error;
  }
  const {receipts} = await readJournal();
  const binding = receipts.find(row => row.kind === 'catalogue' && row.value);
  const cooldown = receipts.reduce((max,row) => row.retryAt ? Math.max(max,Date.parse(row.retryAt)) : max,0);
  if (cooldown > Date.now()) return 'provider_cooldown';
  let request = 0;

  async function attempt(kind, url) {
    if (request > 0) await delay(1000);
    if (Date.now() + 20_000 >= deadline) return null;
    const receipt = {slot, kind, url, sentAt:iso(Date.now()), fetchedAt:null, httpStatus:null,
      error:null, bodySha256:null, retryAt:null, value:null};
    const suffix = slot+'-'+request++ +'.json';
    await save('attempt-'+suffix,{kind,url,slot,sentAt:receipt.sentAt});
    let bytes;
    try {
      const response = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(18_000)});
      receipt.httpStatus = response.status;
      const retry = retryAfterMilliseconds(response.headers.get('retry-after'),Date.now());
      if (retry !== null || response.status === 429) receipt.retryAt = iso(Date.now() + (retry ?? slotMs));
      bytes = await readBody(response);
    } catch {
      receipt.error = 'transport_or_body_error';
    }
    receipt.fetchedAt = iso(Date.now());
    if (bytes !== undefined) {
      receipt.bodySha256 = await archive(bytes);
      if (receipt.httpStatus !== 200) receipt.error = 'http_error';
      else {
        try { receipt.value = projectReceipt(bytes,receipt); }
        catch { receipt.error = 'invalid_source_data'; }
      }
    }
    await save('receipt-'+suffix,receipt);
    return receipt;
  }

  let league = binding?.value;
  if (!league && slot % plan.catalogueEverySlots === 0) {
    const result = await attempt('catalogue',catalogueUrl);
    league = result?.value;
    if (result?.retryAt) return 'provider_cooldown';
  }
  if (!league) return 'main_league_pending';
  const graph = await attempt('graph',leagueRosterOriginal(league));
  if (!graph?.value || graph.retryAt) return 'graph_unavailable_or_paused';
  const retained = new Set(receipts.filter(row => row.kind === 'map' && row.value).map(row => row.value.matchId));
  const lastAttempt = new Map();
  for (const row of receipts.filter(row => row.kind === 'map')) {
    const current = lastAttempt.get(row.url) ?? -1;
    lastAttempt.set(row.url, Math.max(row.slot,current));
  }
  const wanted = new Set(graph.value.filter(row => row.terminal).flatMap(row => row.matches.map(match => match.id)));
  const pending = [...wanted].filter(id => !retained.has(id)).map(id => ({id,url:leagueMapOriginal(league,id)}))
    .sort((a,b) => (lastAttempt.get(a.url) ?? -1) - (lastAttempt.get(b.url) ?? -1) || a.id.localeCompare(b.id));
  for (const {url} of pending.slice(0,plan.mapLimitPerSlot)) {
    const result = await attempt('map',url);
    if (!result || result.retryAt || result.httpStatus >= 500 || result.httpStatus === null) break;
  }
  return 'observed';
}

async function saveFinalReport(bytes) {
  const temp = await mkdtemp(join(dirname(output),'.bo3-final-'));
  const staged = join(temp,'report.json');
  try {
    await writeFile(staged,bytes,{flag:'wx',flush:true});
    try {
      await link(staged,output);
      return 'saved';
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      assert(await readFile(output,'utf8') === bytes,'final report differs from the saved file');
      return 'already_saved';
    }
  } finally {
    await unlink(staged).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(temp);
  }
}

async function report() {
  const asOf = Date.now();
  if (action === 'report-final' && asOf < end) return {status:'not_due'};
  const {receipts,reservations,attempts} = await readJournal(true);
  const elapsedSlots = Math.min(slots,Math.max(0,Math.floor((asOf-start)/slotMs)));
  const summary = summarizeTiming(plan,receipts,slots);
  const result = {format:'bo3-live-timing-observation-v1', planSha256:sha(planBytes),
    state:asOf < start ? 'not_started' : asOf < end ? 'collecting' : 'window_closed',
    ...summary, elapsedSlots, reservedSlots:reservations.length, reservedAttempts:attempts.length,
    missedElapsedSlots:elapsedSlots - reservations.filter(name => Number(name.slice(5,-5)) < elapsedSlots).length,
    attemptsWithoutReceipt:attempts.length - receipts.length};
  const bytes = JSON.stringify(result,null,2)+'\n';
  let status = 'saved';
  if (action === 'report-final') status = await saveFinalReport(bytes);
  else await writeFile(output,bytes,{flag:'wx'});
  return {status,state:result.state,verifiedBo3:result.verifiedBo3,beforeStart:result.beforeStart,
    noCompleteReceiptBeforeStart:result.noCompleteReceiptBeforeStart};
}

console.log(JSON.stringify(action === 'poll' ? {status:await poll()} : await report()));
