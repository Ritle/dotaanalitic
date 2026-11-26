import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {auditSeriesMembership, valveMembershipSource} from './series-membership-core.mjs';
import {buildSeriesDevelopmentDataset} from './series-development-core.mjs';
import {reviewFavourites} from './review-series-favourites.mjs';

// Editions and probability range fixed in coordination/active-work at 0a832c1.
const editionNames = {'19696':'DreamLeague 29','19719':'The International 2026','19785':'Esports World Cup 2026'};
const inputs = {
  inventory:['.tools/s309-development-inventory-r1.json','ddb668a0f5f4c6ffaf28db15354de3a237e978ff58c87075f5fbf8209ee86c2b'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a'],
  exposure:['.tools/s304-series-reconciliation-r1.json','ddffc46af97c411bba20e5d3c407a30584f8be076e8511f866df3eb73173c9e3'],
  valve:['docs/evidence/s3-09-calibration-replication-valve.json.gz','b4dbfcfcc82b4b66b12b45afde44e0da6ffed08eb30bf0c1588fcb7eb52341aa']
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function load([path, digest]) {
  const bytes = await readFile(path);
  assert.equal(hash(bytes),digest,path);
  return JSON.parse(path.endsWith('.gz') ? gunzipSync(bytes) : bytes);
}
const [inventory,corpus,exposure,receipts] = await Promise.all(Object.values(inputs).map(load));
assert.deepEqual(Object.keys(receipts),Object.keys(editionNames));
const sources = Object.entries(receipts).map(([id,{body,url,fetchedAt}]) => {
  const bytes = Buffer.from(body);
  assert.equal(new URL(url).searchParams.get('league_id'),id);
  return valveMembershipSource(bytes,{file:id,url,fetchedAt,sha256:hash(bytes)},id);
});
const checked = auditSeriesMembership(corpus,exposure.result.ledger,sources);
const local = new Map(corpus.audit.rows.map(row => [row.providerSeriesId,row]));
const groups = corpus.plans.flatMap(plan => plan.groups);
const excluded = new Set(sources.flatMap(source => source.rows.flatMap(node => node.mapIds)));
for (const group of groups) {
  if (group.maps.some(map => Object.hasOwn(editionNames,map.externalLeague))) {
    for (const id of group.mapIds) excluded.add(id);
  }
}
const byNode = Map.groupBy(checked.rows.filter(row => row.source),row => row.source.valveLeagueId+'/'+row.source.nodeId);
const targets = [], series = [], emptyNodes = {};
for (const source of sources) {
  const edition = source.source.path;
  emptyNodes[edition] = 0;
  for (const node of source.rows) {
    if (node.bestOf !== 3 || node.reasons.includes('SOURCE_NODE_NOT_COMPLETED')) continue;
    if (!node.mapIds.length) { emptyNodes[edition]++; continue; }
    const matches = byNode.get(edition+'/'+node.nodeId) ?? [];
    const row = matches.length === 1 ? matches[0] : null;
    // The new Valve receipt verifies retrospective labels only. Preserve its real date.
    const reasons = row ? row.reasons.filter(r => r !== 'SOURCE_AFTER_CORPUS_SNAPSHOT') :
      [matches.length ? 'AMBIGUOUS_LOCAL_GROUP' : 'LOCAL_GROUP_UNAVAILABLE'];
    const record = {edition,nodeId:node.nodeId,valveSeriesId:node.providerSeriesId,mapIds:node.mapIds,
      localSeriesId:row?.providerSeriesId??null,membershipReasons:row?.reasons??[],reasons};
    series.push(record);
    if (reasons.length) continue;
    const audited = local.get(row.providerSeriesId);
    assert.equal(audited.independence,'exposed','unexpected series outside prior exposure');
    assert(audited.terminalObserved && audited.observedWinnerTeamId);
    const group = groups.find(g => g.providerSeriesId === row.providerSeriesId);
    targets.push({...row,seriesLabelReady:true,verifiedSeriesStartAt:audited.observedFirstMapAt,
      completedAt:group.maps.map(m => m.outcome.completedAt).sort().at(-1),winnerTeamId:audited.observedWinnerTeamId});
  }
}
const dataset = buildSeriesDevelopmentDataset(inventory,{...checked,rows:targets},corpus,excluded);
assert.equal(dataset.syntheticOnly,false);
const labels = new Map(dataset.labels.map(row => [row.seriesKey,row]));
const samples = [];
for (const row of dataset.rows) {
  const record = series.find(s => 'opendota:'+s.localSeriesId === row.seriesKey);
  record.reasons = row.reasons;
  if (row.status !== 'ready') continue;
  assert(row.result.history.usedMatchIds.every(id => !excluded.has(id)));
  record.difference = row.result.features.eloDifference;
  record.teamAWon = labels.get(row.seriesKey).teamAWon;
  samples.push({id:row.seriesKey,edition:record.edition,difference:record.difference,teamAWon:record.teamAWon});
}
const calibration = reviewFavourites(samples);
function summary(records, scored, bins = []) {
  const band = bins.filter(bin => bin.lower >= 0.60 && bin.upper <= 0.90);
  const n = band.reduce((sum,bin) => sum+bin.n,0);
  const wins = band.reduce((sum,bin) => sum+bin.wins,0);
  const mean = key => n ? band.reduce((sum,bin) => sum+(bin[key]??0)*bin.n,0)/n : null;
  return {played:records.length,scored:scored.length,withFavourite:scored.filter(s=>s.difference!==0).length,
    n,wins,observed:n?wins/n:null,meanSeries:mean('meanSeries'),meanElo:mean('meanElo')};
}
const editions = Object.fromEntries(Object.keys(editionNames).map(id => [id,
  summary(series.filter(s=>s.edition===id),samples.filter(s=>s.edition===id),calibration.editions[id]?.bySeriesProbability)]));
console.log(JSON.stringify({format:'bo3-calibration-replication-v1',purpose:'development_only',independent:false,deployable:false,
  registration:'0a832c10abca7dd3ba092b7646205df68c53d817',inputs,editionNames,emptyNodes,sources:sources.map(s=>s.source),
  historyExcludedMapCount:excluded.size,editions,pooled:summary(series,samples,calibration.pooled.bySeriesProbability),
  calibration,series},null,2));
