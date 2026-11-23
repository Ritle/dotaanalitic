/** Supplemental, post-game labels for frozen receipt-before-start suggestions only. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {OpenDotaClient, OpenDotaError, PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';

const ledgerSha = 'dde01501d5b67f7fbcff5f79e71ce005a7f91fb1570761efe96999711bdceb16';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function pinned(path, digest) {
  const bytes = readFileSync(path);
  assert.equal(sha(bytes), digest);
  return JSON.parse(bytes);
}
const capturePath = '.tools/h3-expected-position-reference-receipts.json';
const reportPath = 'docs/evidence/s3-04-h3-expected-position-reference-check.json';
const complete = roles => roles.length === 10 && [roles.slice(0,5),roles.slice(5)].every(side =>
  side.every(r => Number.isInteger(r) && r>=1 && r<=5) && new Set(side).size === 5);
const write = (path,data) => writeFileSync(path,JSON.stringify(data,null,2)+'\n',{flag:'wx'});

async function capture(ids) {
  assert(!existsSync(capturePath),'Capture already exists');
  const url = new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost'].includes(url.hostname),'Expected local budget database');
  const db = createDatabase(url.href);
  try {
    const limits = {rpm:Number(process.env.OPENDOTA_RPM_BUDGET ?? 45), daily:Number(process.env.OPENDOTA_DAILY_BUDGET ?? 2000),
      monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET ?? 45000)};
    const client = new OpenDotaClient({attempts:2, maxRequests:ids.length*2, requestsPerMinute:Math.min(limits.rpm,25),
      timeoutMs:20000, apiKey:process.env.OPENDOTA_API_KEY},{budget:new PostgresProviderBudget(db,limits)});
    const rows = [];
    for (const id of ids) {
      try {
        const receipt = await client.getMatchSource(id);
        const body = JSON.parse(receipt.rawBody);
        rows.push({id,source:receipt.source, matchId:String(body.match_id), start:body.start_time,
          seriesId:String(body.series_id),duration:body.duration,players:(body.players ?? []).map(p => ({
            slot:p.player_slot,accountId:String(p.account_id),heroId:p.hero_id,role:p.position_est ?? null}))});
      } catch (error) {
        if (!(error instanceof OpenDotaError)) throw error;
        rows.push({id,reason:error.code});
        if (['source_rate_limited','request_budget_exhausted'].includes(error.code)) {
          rows.push(...ids.slice(rows.length).map(next => ({id:next,reason:'budget_stop'})));
          break;
        }
      }
    }
    write(capturePath,{format:'h3-expected-position-reference-receipts-v1',ledgerSha,requests:client.requestsUsed,rows});
  } finally { await db.destroy(); }
}

export function compareReference(r,map,meta,predictions) {
  if (r.reason) return {id:r.id,reason:r.reason};
  if (!Array.isArray(r.players) || !r.source) return {id:r.id,reason:'reference_incomplete'};
  const players = [...r.players].sort((a,b) => a.slot-b.slot);
  if (r.matchId !== r.id || r.seriesId !== meta.sourceSeriesId || r.source.provider !== 'opendota' ||
    r.source.endpoint !== '/matches/'+r.id || !/^[a-f0-9]{64}$/.test(r.source.payloadSha256) ||
    r.start*1000 !== Date.parse(map.startedAt) || (r.start+r.duration)*1000 !== Date.parse(meta.completedAt) ||
    !(Date.parse(r.source.fetchedAt)>Date.parse(meta.completedAt)) || players.length!==10 ||
    players.some((p,i) => p.slot!==map.members[i].slot || p.accountId!==map.members[i].accountId || p.heroId!==map.members[i].heroId))
    return {id:r.id,reason:'context_conflict'};
  if (!complete(players.map(p => p.role))) return {id:r.id,reason:'reference_incomplete'};
  const used = predictions.filter(p => p.role!==null).length;
  const hit = predictions.filter((p,i) => p.role === players[i].role).length;
  return {id:r.id,seriesId:r.seriesId,sourceSha256:r.source.payloadSha256,correct:hit,compared:used};
}

function evaluate(ids,ledger,maps,metadata) {
  const bytes = readFileSync(capturePath);
  const raw = JSON.parse(bytes);
  assert.equal(raw.ledgerSha, ledgerSha);
  assert.deepEqual(raw.rows.map(r => r.id),ids);
  const details = raw.rows.map(r => compareReference(r,maps.get(r.id),metadata.get(r.id),ledger.predictions[r.id].receiptBeforeStart));
  const correct = details.reduce((n,r) => n+(r.correct ?? 0),0);
  const compared = details.reduce((n,r) => n+(r.compared ?? 0),0);
  return {format:'h3-expected-position-reference-check-v1',ledgerSha,receiptBundleSha256:sha(bytes),
    requests:raw.requests,details,correct,compared,agreement:compared ? correct/compared : null};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ledger = pinned('.tools/h3-expected-positions-r1.json',ledgerSha);
  const maps = new Map(pinned('.tools/h3-role-lane-sources-r1.json',ledger.inputs['.tools/h3-role-lane-sources-r1.json'])
    .maps.map(m => [m.matchId,m]));
  const metadata = new Map(pinned('.tools/s304-r2-metadata-r1.json',ledger.inputs['.tools/s304-r2-metadata-r1.json'])
    .map(m => [m.matchId,m]));
  const ids = Object.keys(ledger.predictions).filter(id => ledger.predictions[id].receiptBeforeStart.some(p => p.role!==null)
    && !complete(maps.get(id).members.map(p => p.estimated))).sort();
  assert.equal(ids.length,7);
  const mode = process.argv[2];
  if (mode === 'capture') await capture(ids);
  else {
    const report = evaluate(ids,ledger,maps,metadata);
    if (mode === 'write') write(reportPath,report);
    else {
      assert.equal(mode,'verify');
      assert.deepEqual(report,JSON.parse(readFileSync(reportPath)));
    }
    console.log(JSON.stringify(report));
  }
}
