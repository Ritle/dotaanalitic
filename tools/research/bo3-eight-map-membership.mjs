import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { id, sha } from './exposure-ledger-core.mjs';
import { linkSiblings } from './bo3-2026-map-series-links.mjs';
import { valveMembershipSource } from './series-membership-core.mjs';

const prefix = 'docs/evidence/s3-09-';
const planPath = 'tools/research/bo3-direct-esl-registration-plan-r4.json';
const planHash = '494d1a9bd61e3f7b03bb273977c9d508b2f75f0485e6ce19851fe9828d1fb390';
const previousPath = prefix+'bo3-2026-map-series-links.json';
const previousHash = '140dd54bf22ba36253ff726f52401dd5fc91f1e2fc97a82eebe80e04de136f20';
const sourcePath = prefix+'eight-map-membership-sources.json.gz';
const sourceHash = '51150745448f0d1184b8508f671c8c394abdfd6c2180eed595e419a5aeadcd05';
const output = prefix+'eight-map-membership.json';
const ledgerPath = prefix+'series-exposure-review-r8.json';
const newPlanPath = 'tools/research/bo3-direct-esl-registration-plan-r5.json';
const json = x=>JSON.stringify(x,null,2)+'\n';
const sorted = x=>[...x].sort();

export async function replay(capturedAt) {
  const plan = await pinned(planPath,planHash);
  const inventory = plan.exposure.inventory;
  const parent = await pinned(inventory.path,inventory.sha256);
  const previous = await pinned(previousPath,previousHash);
  assert.equal(previous.sources.ledger,inventory.sha256);
  const targets = previous.links.filter(r=>r.seriesAlreadyExcluded===null);
  const leagues = sorted(new Set(targets.map(r=>id(r.league))));
  const records = await pinned(sourcePath,sourceHash);
  assert.equal(records.length,1+leagues.length);
  for (const r of records) {
    assert.equal(sha(r.content),r.sha256);
    assert(Date.parse(previous.asOf)<=Date.parse(r.fetchedAt) && Date.parse(r.fetchedAt)<=Date.parse(capturedAt));
  }
  const [od,...valve] = records;
  const explorer = new URL(od.url);
  assert.equal(explorer.origin+explorer.pathname,'https://api.opendota.com/api/explorer');
  assert.equal(explorer.searchParams.get('sql'),'SELECT leagueid::text,match_id::text,series_id::text,series_type,count(*) OVER ()::int AS total FROM matches WHERE leagueid IN ('+leagues.join(',')+') ORDER BY leagueid,match_id LIMIT 1000');
  const {rows,err} = JSON.parse(od.content);
  assert.equal(err,null);
  const byMap = new Map();
  for (const r of rows) {
    assert.equal(r.total,rows.length,'truncated OpenDota metadata');
    assert(leagues.includes(id(r.leagueid)) && !byMap.has(id(r.match_id)));
    if (r.series_id!==null && r.series_id!=='0') id(r.series_id);
    byMap.set(r.match_id,r);
  }
  const oldMaps = new Set(parent.mapIds), oldSeries = new Set(parent.seriesKeys);
  const seen = new Set(), addedMaps = new Set(), addedSeries = new Set();
  const links = [], extraMaps = [], editions = [];
  for (const [i,rec] of valve.entries()) {
    const league = leagues[i];
    assert.equal(new URL(rec.url).searchParams.get('league_id'),league);
    const bracket = valveMembershipSource(Buffer.from(rec.content),{...rec,file:rec.url},rec.url).rows;
    const targetIds = targets.filter(r=>r.league===league).map(r=>r.map);
    let observedMaps = 0;
    for (const g of bracket) for (const m of g.matches) {
      if (!g.teams.includes(m.winner)) continue;
      assert(!seen.has(m.id),'duplicate winner map across nodes or leagues');
      seen.add(m.id);
      observedMaps++;
      const direct = byMap.get(m.id);
      if (direct) assert.equal(direct.leagueid,league);
      const native = direct?.series_id;
      const bridge = !native || native==='0' ? linkSiblings(m.id,league,bracket,rows) : null;
      const series = id(bridge?.openDotaSeriesId ?? native);
      const key = JSON.stringify(['opendota',series]);
      if (!oldSeries.has(key)) addedSeries.add(key);
      const isTarget = targetIds.includes(m.id);
      if (isTarget || !oldMaps.has(m.id)) {
        const detail = {leagueId:league,mapId:m.id,bestOf:g.bestOf,valveNodeId:g.nodeId,valveSeriesId:g.providerSeriesId,
          directOpenDotaSeriesId:native??null,openDotaSeriesId:series,seriesInParent:oldSeries.has(key),
          otherMaps:g.mapIds.filter(s=>s!==m.id).map(map=>({map,inParent:oldMaps.has(map)})),sourceWarnings:g.reasons};
        if (isTarget) links.push(detail);
        if (!oldMaps.has(m.id)) {addedMaps.add(m.id);extraMaps.push(detail);}
      }
    }
    editions.push({leagueId:league,openDotaRows:rows.filter(r=>r.leagueid===league).length,
      valveNodes:bracket.length,observedWinnerMaps:observedMaps});
  }
  assert.deepEqual(sorted(links.map(r=>r.mapId)),sorted(targets.map(r=>r.map)));
  const report = {format:'bo3-eight-map-membership-v1',capturedAt,
    sources:{[previousPath]:previousHash,[sourcePath]:sourceHash,[inventory.path]:inventory.sha256},
    editions,links,extraMaps,newSeriesKeys:sorted(addedSeries),registrationAllowed:false};
  const mapIds = sorted([...oldMaps,...addedMaps]), seriesKeys = sorted([...oldSeries,...addedSeries]);
  const ledger = {format:parent.format,capturedAt,completeGlobalInventory:false,registrationAllowed:false,
    sources:{[inventory.path]:inventory.sha256,[output]:sha(json(report))},
    added:{maps:addedMaps.size,openDotaSeries:addedSeries.size,pandaScoreSeries:0},
    summary:{maps:mapIds.length,openDotaSeries:parent.summary.openDotaSeries+addedSeries.size,pandaScoreSeries:parent.summary.pandaScoreSeries},
    mapIds,seriesKeys};
  const updatedPlan = {...plan,preparedAt:capturedAt,exposure:{...plan.exposure,inventory:{path:ledgerPath,sha256:sha(json(ledger))}}};
  return {report,ledger,updatedPlan};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode = process.argv[2];
  assert(['capture','verify'].includes(mode));
  let capturedAt;
  try { capturedAt = JSON.parse(await readFile(output)).capturedAt; }
  catch (error) {
    if (mode!=='capture' || error.code!=='ENOENT') throw error;
    capturedAt = new Date().toISOString();
  }
  const {report,ledger,updatedPlan} = await replay(capturedAt);
  for (const [path,data] of [[output,report],[ledgerPath,ledger],[newPlanPath,updatedPlan]]) {
    const bytes = json(data);
    if (mode==='capture') {
      try { await saveOnce(path,bytes); }
      catch (error) { if (error.code!=='EEXIST') throw error; }
    }
    assert.equal(sha(await readFile(path)),sha(bytes),path);
  }
  console.log({linked:report.links.length,added:ledger.added,summary:ledger.summary});
}
