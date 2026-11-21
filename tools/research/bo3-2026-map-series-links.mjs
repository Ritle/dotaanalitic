import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createDatabase, sql } from '../../packages/db/dist/index.js';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { id } from './exposure-ledger-core.mjs';
import { valveMembershipSource } from './series-membership-core.mjs';

const prefix = 'docs/evidence/s3-09-';
const output = prefix+'bo3-2026-map-series-links.json';
const coveragePath = prefix+'bo3-2026-archive-coverage.json';
const coverageHash = 'b6044c72e05729a4a900994fbfc9a47dd4b6c960e32a7012ffe28f7bf8a4719b';
const planHash = '494d1a9bd61e3f7b03bb273977c9d508b2f75f0485e6ce19851fe9828d1fb390';
const sorted = values => [...new Set(values)].sort();
const seriesKey = s => JSON.stringify(['opendota',s]);

// Only a membership link for exposure review. Each sibling must point to the
// same OpenDota series, without maps outside the Valve node in that edition.
export function linkSiblings(map,league,bracket,metadata) {
  const groups = bracket.filter(g=>g.leagueId===league && g.mapIds.includes(map));
  if (!groups.length) return null;
  assert.equal(groups.length,1,'ambiguous Valve membership');
  const [group] = groups;
  // A score inconsistency can affect the official result. The two Valve
  // membership lists must still agree before excluding the related series.
  assert(group.reasons.every(r=>r==='SOURCE_SCORE_MAP_COUNT_MISMATCH'),'inconsistent Valve membership');
  const siblings = group.mapIds.filter(m=>m!==map);
  assert(siblings.length && new Set(group.mapIds).size===group.mapIds.length);
  assert(!bracket.some(g=>g!==group && g.leagueId===league && g.mapIds.some(m=>siblings.includes(m))),
    'sibling appears in another Valve node');
  const local = metadata.filter(r=>String(r.leagueid)===league);
  const series = sorted(local.filter(r=>siblings.includes(r.match_id) && r.series_id && r.series_id!=='0').map(r=>id(r.series_id)));
  if (!series.length) return null;
  assert.equal(series.length,1,'conflicting OpenDota sibling series');
  const [native] = series;
  const members = sorted(local.filter(r=>r.series_id===native).map(r=>id(r.match_id)));
  assert(members.every(m=>group.mapIds.includes(m)),'OpenDota series extends beyond Valve node');
  if (!siblings.every(m=>members.includes(m))) return null;
  assert(local.filter(r=>r.match_id===map && r.series_id && r.series_id!=='0').every(r=>r.series_id===native),'target conflicts with siblings');
  return {valveNodeId:group.nodeId,valveSeriesId:group.providerSeriesId,openDotaSeriesId:native,
    siblingMapIds:siblings,sourceWarnings:group.reasons};
}

async function dbProjection(maps,meetings,asOf) {
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const receipts = (await sql`SELECT provider_match_id AS map, source_payload->>'match_id' AS "sourceMap",
        source_payload->>'leagueid' AS league, source_payload->>'series_id' AS series,
        status, payload_sha256 AS sha256, fetched_at AS "fetchedAt"
        FROM provider_ingest_receipts WHERE provider='opendota' AND provider_match_id=ANY(${maps}::text[])
        AND fetched_at<=${asOf}::timestamptz ORDER BY provider_match_id,id`.execute(tx)).rows;
      const journal = (await sql`SELECT provider_match_id::text AS meeting, observation_sha256 AS sha256
        FROM journal_provider_result_receipts WHERE provider_match_id=ANY(${meetings.map(r=>r.id)}::bigint[])
        AND recorded_at<=${asOf}::timestamptz ORDER BY provider_match_id,id`.execute(tx)).rows;
      const windows = [];
      for (const r of meetings) {
        const result = await sql`SELECT id::text AS map FROM matches WHERE started_at BETWEEN
          ${r.beginAt}::timestamptz AND ${r.endAt}::timestamptz ORDER BY id`.execute(tx);
        windows.push({meeting:r.id,beginAt:r.beginAt,endAt:r.endAt,canonicalMapsInWindow:result.rows.map(x=>x.map)});
      }
      return JSON.parse(JSON.stringify({receipts,journal,windows}));
    });
  } finally {await db.destroy();}
}

async function build(mode,saved) {
  const coverage = await pinned(coveragePath,coverageHash);
  const ledgerPath = prefix+'series-exposure-review-r7.json';
  const plan = await pinned('tools/research/bo3-direct-esl-registration-plan-r4.json',planHash);
  assert.equal(plan.exposure.inventory.path,ledgerPath);
  const ledger = await pinned(ledgerPath,plan.exposure.inventory.sha256);
  assert.equal(ledger.sources[coveragePath],coverageHash);
  const targets = coverage.editions.flatMap(e=>e.observedWithoutOpenDotaSeries.map(map=>({map,league:e.leagueId})));
  const load = path=>pinned(path,coverage.sources[path]);
  const metadata = [];
  for (const path of Object.keys(coverage.sources).filter(p=>p.includes('opendota-series-2026-'))) {
    const data = await load(path);
    for (const batch of data.requests) metadata.push(...batch.rows);
  }
  const valvePath = '.tools/essence-1793320-valve.raw';
  const receipt = (await load(prefix+'essence-prematch.json')).input.valve.receipt;
  assert.equal(receipt.sha256,coverage.sources[valvePath]);
  const bracket = valveMembershipSource(await readFile(valvePath),{...receipt,file:valvePath},valvePath).rows;
  const results = await load(prefix+'blast-nov20-results.json');
  assert.equal(new URL(results.url).pathname,'/series/'+coverage.blast.pandaScoreEditionId+'/matches');
  const meetings = results.completed;
  const asOf = saved?.asOf ?? new Date().toISOString();
  assert(Date.parse(asOf)>=Date.parse(ledger.capturedAt));
  const database = mode==='verify' ? saved.database : await dbProjection(targets.map(r=>r.map),meetings,asOf);
  assert.deepEqual(database.journal,[],'archived journal receipts require review');
  const links = targets.map(({map,league})=>{
    assert(ledger.mapIds.includes(map));
    const local = database.receipts.filter(r=>r.map===map);
    assert(local.every(r=>r.sourceMap===map && r.league===league && Date.parse(r.fetchedAt)<=Date.parse(asOf)));
    const rows = metadata.filter(r=>r.match_id===map && String(r.leagueid)===league);
    const direct = sorted([...rows.map(r=>r.series_id),...local.map(r=>r.series)].filter(s=>s && s!=='0').map(id));
    assert(direct.length<=1,'conflicting direct IDs');
    const viaBracket = linkSiblings(map,league,bracket,metadata);
    if (viaBracket && direct.length) assert.equal(viaBracket.openDotaSeriesId,direct[0]);
    const series = direct[0] ?? viaBracket?.openDotaSeriesId ?? null;
    return {map,league,openDotaMetadataRows:rows.length,localReceipts:local.length,
      directSeriesId:direct[0]??null,viaBracket,seriesAlreadyExcluded:series ? ledger.seriesKeys.includes(seriesKey(series)):null};
  });
  const blast = meetings.map(m=>{
    assert(ledger.seriesKeys.includes(JSON.stringify(['pandascore',id(m.id)])));
    assert(m.maps.length>0 && m.maps.every(g=>Object.keys(g).sort().join(',')==='forfeit,position,status,winner'));
    const window = database.windows.find(w=>w.meeting===m.id);
    assert(window && window.beginAt===m.beginAt && window.endAt===m.endAt);
    assert.deepEqual(window.canonicalMapsInWindow,[],'candidate map requires independent linkage');
    return {meeting:m.id,positions:m.maps.map(g=>g.position),verifiedNativeMapIds:[],seriesAlreadyExcluded:true};
  });
  return {format:'bo3-2026-map-series-links-v1',asOf,
    sources:{plan:planHash,coverage:coverageHash,ledger:plan.exposure.inventory.sha256},
    links,blast,database,registrationAllowed:false};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode = process.argv[2];
  assert(['capture','verify','verify-db'].includes(mode));
  const saved = mode==='capture' ? null : JSON.parse(await readFile(output));
  const report = await build(mode,saved);
  if (saved) assert.deepEqual(report,saved);
  else await saveOnce(output,JSON.stringify(report,null,2)+'\n');
  console.log({maps:report.links.length,linked:report.links.filter(r=>r.viaBracket || r.directSeriesId).length,blast:report.blast.length});
}
