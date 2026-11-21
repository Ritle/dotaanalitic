import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { id, sha } from './exposure-ledger-core.mjs';
import { rememberMembership, outcomeIds } from './bo3-bracket-exposure.mjs';
import { valveMembershipSource } from './series-membership-core.mjs';

const prefix = 'docs/evidence/s3-09-';
const output = prefix + 'bo3-2026-archive-coverage.json';
const sorted = values => [...values].sort();

export function coverage(metadata, observed, excluded) {
  const known = new Set([...metadata, ...observed]);
  return {
    known: known.size,
    observed: observed.size,
    alreadyExcluded: [...known].filter(key => excluded.has(key)).length,
    newExclusions: sorted([...observed].filter(key => !excluded.has(key))),
    onlyMetadataOutsideLedger: sorted([...metadata].filter(key => !observed.has(key) && !excluded.has(key))),
  };
}

async function build() {
  const sources = {};
  async function load(path, digest) {
    sources[path] = digest;
    return pinned(path, digest);
  }
  const catalog = await load(prefix+'bo3-2026-candidates.json','c3ac114260db137598e7af0578acec97080dc5c55961dcf7db4264de7d483904');
  const parent = await load(prefix+'series-exposure-review-r6.json','f9d162682d93cf052321bab12afe4925c1f387407aa70069b761381246fad1a9');
  const maps = new Set(parent.mapIds), series = new Set(parent.seriesKeys), index = new Map();
  const editions = new Map(catalog.editions.map(e => [e.leagueId, {
    name:e.name, scope:e.scope, metadata:new Set(), valveMembership:new Set(),
    inventory:new Set(), openDotaResults:new Set(), valveResults:new Set(),
  }]));
  function addMetadata(league, map, nativeSeries) {
    editions.get(league).metadata.add(id(map));
    rememberMembership(index,league,map,nativeSeries);
  }
  const batches = catalog.sources.filter(s => s.path.includes('opendota-series-2026-'));
  assert.equal(batches.length,2);
  for (const source of batches) {
    const data = await load(source.path,source.sha256);
    for (const request of data.requests) for (const r of request.rows) {
      const league = String(r.leagueid);
      if (editions.has(league)) addMetadata(league,r.match_id,r.series_id);
    }
  }
  const membership = await load('.tools/s309-2026-valve-membership-all.json','519629178f517a11c5f0e6dc19f89a101484a9e2f050742ef5d2b619c7e4729a');
  assert.equal(membership.candidateAuditSha256, sources[prefix+'bo3-2026-candidates.json']);
  for (const a of membership.archives) {
    assert.equal(new URL(a.url).searchParams.get('league_id'),a.leagueId);
    for (const group of a.matches) for (const node of group.nodes) for (const map of node.mapIds) {
      editions.get(a.leagueId).valveMembership.add(id(map));
    }
  }
  const ii = await load(prefix+'essence-ii-membership.json.gz','4ee233748554740e1acc9e6b936ece94b343c661780cee265ba2d34fd1a5c08a');
  assert.equal(new URL(ii.valve.url).searchParams.get('league_id'),'20009');
  for (const row of ii.maps.data) addMetadata('20009',row.match_id,row.series_id);
  for (const node of ii.valve.data.nodes) for (const map of node.maps) editions.get('20009').valveMembership.add(id(map));
  const quality = await load(prefix+'bo3-final-direct-quality.json','335bbb5611a3a86d070ef9aca614636e17dd4e79948e30b282ac0f95c492b306');
  const inventory = await load(quality.inventory.path,quality.inventory.sha256);
  const leagueByMap = new Map(inventory.metadata.map(m => [m.matchId,m.leagueId]));
  const aliases = new Map(inventory.source.aliases.filter(a=>a.provider==='opendota').map(a=>[a.seriesId,a.providerSeriesId]));
  for (const m of inventory.source.candidates) {
    const league = leagueByMap.get(m.matchId);
    if (!editions.has(league) || typeof m.radiantWin !== 'boolean') continue;
    editions.get(league).inventory.add(id(m.matchId));
    if (m.seriesSourceMatched) rememberMembership(index,league,m.matchId,aliases.get(m.seriesId));
  }
  const essence = await load(prefix+'essence-prematch.json','c44156ce297aaf6a76fbb9f4f64f07464eba7a286cac8e055571fbfe0955b7a7');
  const valvePath = '.tools/essence-1793320-valve.raw', receipt = essence.input.valve.receipt;
  const bytes = await readFile(valvePath);
  sources[valvePath] = receipt.sha256;
  const bracket = valveMembershipSource(bytes,{...receipt,file:valvePath},valvePath);
  assert.equal(new URL(receipt.url).searchParams.get('league_id'),'20486');
  for (const group of bracket.rows) for (const m of group.matches) {
    editions.get('20486').valveMembership.add(m.id);
    if (group.teams.includes(m.winner)) editions.get('20486').valveResults.add(m.id);
  }
  const details = await load('.tools/essence-1793320-opendota.raw',essence.input.openDota.receipt.sha256);
  for (const row of details.rows) {
    assert.equal(String(row.leagueid),'20486');
    addMetadata('20486',row.match_id,row.series_id);
    if (typeof row.radiant_win === 'boolean') editions.get('20486').openDotaResults.add(row.match_id);
  }
  const rows = [];
  for (const [league,e] of editions) {
    const metadata = new Set([...e.metadata,...e.valveMembership]);
    const observed = new Set([...e.inventory,...e.openDotaResults,...e.valveResults]);
    const joined = outcomeIds(league,[...observed],index);
    rows.push({leagueId:league,name:e.name,scope:e.scope,openDotaMetadataMaps:e.metadata.size,
      valveMembershipMaps:e.valveMembership.size,inventoryWinnerMaps:e.inventory.size,
      openDotaDetailWinnerMaps:e.openDotaResults.size,valveWinnerMaps:e.valveResults.size,
      maps:coverage(metadata,observed,maps),newSeriesKeys:joined.seriesKeys.filter(key=>!series.has(key)),
      observedWithoutOpenDotaSeries:sorted([...observed].filter(map=>!index.has(league+'/'+map)))});
  }
  const schedule = await load(prefix+'blast-ix-stage-membership-audit.json','3a1107026b6823cd1754a388da251f3e99fac18c827b2f2bc85177e1a15baa19');
  const results = await load(prefix+'blast-nov20-results.json','0372cce9fa4780e325851ee0a985c9fae2a6cace981729707dfb9cba67f5b762');
  assert.equal(new URL(results.url).pathname,'/series/'+schedule.editionId+'/matches');
  const key = native => JSON.stringify(['pandascore',id(native)]);
  const scheduled = new Set(schedule.edition.rows.map(r=>{assert.equal(r.editionId,schedule.editionId);return key(r.matchId);}));
  const completed = new Set(results.completed.map(r=>{
    assert(r.teams.some(t=>t.id===r.winner) && Number.isFinite(Date.parse(r.endAt)));
    return key(r.id);
  }));
  const blast = {name:'BLAST Slam IX',pandaScoreEditionId:schedule.editionId,resultSnapshotAt:results.asOf,
    series:coverage(scheduled,completed,series)};
  const addedMaps = sorted(new Set(rows.flatMap(r=>r.maps.newExclusions)));
  const addedSeries = sorted(new Set([...rows.flatMap(r=>r.newSeriesKeys),...blast.series.newExclusions]));
  return {format:'bo3-2026-archive-coverage-v1',sources,editions:rows,blast,addedMaps,addedSeries,
    completeGlobalInventory:false,registrationAllowed:false};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode = process.argv[2];
  assert(['capture','capture-revisions','verify'].includes(mode));
  const report = await build();
  const bytes = JSON.stringify(report,null,2)+'\n';
  if (mode==='capture') await saveOnce(output,bytes);
  else assert.equal(sha(await readFile(output)),sha(bytes));
  if (mode!=='capture') {
    const ledgerPath = prefix+'series-exposure-review-r7.json';
    const parentPath = prefix+'series-exposure-review-r6.json';
    const planPath = 'tools/research/bo3-direct-esl-registration-plan-r4.json';
    const parent = await pinned(parentPath,report.sources[parentPath]);
    const capturedAt = mode==='verify' ? JSON.parse(await readFile(ledgerPath)).capturedAt : new Date().toISOString();
    assert(Date.parse(capturedAt)>=Date.parse(parent.capturedAt));
    const mapIds = sorted(new Set([...parent.mapIds,...report.addedMaps]));
    const seriesKeys = sorted(new Set([...parent.seriesKeys,...report.addedSeries]));
    const openDotaSeries = seriesKeys.filter(k=>JSON.parse(k)[0]==='opendota').length;
    const pandaScoreSeries = seriesKeys.filter(k=>JSON.parse(k)[0]==='pandascore').length;
    assert.equal(openDotaSeries+pandaScoreSeries,seriesKeys.length);
    const ledger = {format:parent.format,capturedAt,completeGlobalInventory:false,registrationAllowed:false,
      sources:{[parentPath]:report.sources[parentPath],[output]:sha(bytes)},
      added:{maps:mapIds.length-parent.mapIds.length,openDotaSeries:openDotaSeries-parent.summary.openDotaSeries,
        pandaScoreSeries:pandaScoreSeries-parent.summary.pandaScoreSeries},
      summary:{maps:mapIds.length,openDotaSeries,pandaScoreSeries},mapIds,seriesKeys};
    const ledgerBytes = JSON.stringify(ledger,null,2)+'\n';
    const plan = await pinned('tools/research/bo3-direct-esl-registration-plan-r3.json','eaa47b8fbb340c9bdc90f5804b9466cda7bf5a8b1d3529b14f595fd112be0829');
    assert.equal(plan.exposure.inventory.sha256,report.sources[parentPath]);
    plan.exposure.inventory = {path:ledgerPath,sha256:sha(ledgerBytes)};
    plan.preparedAt = capturedAt;
    for (const [path,content] of [[ledgerPath,ledgerBytes],[planPath,JSON.stringify(plan,null,2)+'\n']]) {
      if (mode==='verify') assert.equal(sha(await readFile(path)),sha(content),path);
      else await saveOnce(path,content);
    }
    console.log(ledger.added,ledger.summary);
  }
}
