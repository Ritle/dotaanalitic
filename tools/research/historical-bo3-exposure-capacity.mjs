import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {classify, frozenExposures} from './bo3-independent-capacity.mjs';
import {reports} from './opening-history-reports.mjs';
import {pinned, sha} from './research-inputs.mjs';
import {fromKeys} from './shared-exposure.mjs';

const fields = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const pins = {
  panel:['.tools/s309-bo3-independent-capacity-20261207-r1.json','7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110'],
  frames:['.tools/pc1-bo3-elo-frames-verified.json','a9e17ae15afbd99c1944bbd9d2ce3cd8396c289d210ad60975a68ebd8c6fb3e1'],
  manifest:['.tools/pc1-bo3-elo-inputs-r1.json','142a46cb62166449a47828d23dbe05d4fc2b8c3190f80b5500ef2c02fa257c0b'],
  policy:['docs/evidence/s3-09-direct-elo-bo3-spec.json','2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f'],
  shared:['.tools/pc1-bo3-admission-exposure-r1.json','c793a145d8a622ca6516ae129d0fc3f02d9f3b88ae8ceed50d18c3addb8ec159'],
  localDb:['.tools/pc1-bo3-local-db-ids-20261207.json','5f581a700a6ea087d2641bfb1ad62ef0b3882315e8dd542e7085f86dad1d13ef'],
  mapIndex:['.tools/pc1-bo3-map-index-20261207.json','32c5b6eeac2321c1d86d085c20861e7fd4c8a3b35dc2fb7f943bc9232d49aa92']
};
const pc1Files = {
  ledger:['s304-exposure-ledger-r2.json','7727f5671c3ff78dd44ff068fe44fc99fc012198178b7392268c6c535354fca7'],
  dl30:['s304-dl30-exposure-ids-r2.json','d59ce0535a1a522b7ba517d62bd85a6fa7059b6d6a465359892718ba7c46b8d7'],
  archived:['shared-map-offline-exposed.json','26b7a96627c3697b78ad9b2484269b3dfdd3a29bbf21217d29c4d2db6831b818']
};
async function localIndexes(directory) {
  const [ledger,dl30,archived] = await Promise.all(Object.values(pc1Files).map(([file,digest]) => pinned(join(directory,file),digest)));
  return {ledger:fromKeys(ledger.result.mapIds,ledger.result.canonicalSeriesKeys),
    dl30:fromKeys(dl30.mapIds,dl30.canonicalSeriesKeys), archived:fromKeys(archived,[])};
}

function sets(inventory) {
  return Object.fromEntries(fields.map(k => [k,new Set(inventory[k])]));
}
export function auditRows(editions, frames, sources, cutoff) {
  const byId = new Map(frames.map(f => [f.meetingId,f]));
  assert.equal(byId.size,frames.length);
  const meetings = new Set(), bound = new Set(), maps = new Set();
  const rows = [];
  const noHits = sets({});
  for (const edition of editions) {
    assert.equal(edition.rows.length,edition.played);
    for (const m of edition.rows) {
      assert(!meetings.has(m.meetingId)); meetings.add(m.meetingId);
      if (m.seriesId) { assert(!bound.has(m.seriesId)); bound.add(m.seriesId); }
      for (const id of m.mapIds) { assert(!maps.has(id)); maps.add(id); }
      const frame = byId.get(m.meetingId);
      if (frame) {
        assert(m.status === 'metadata_candidate' && frame.edition === edition.slug && m.seriesId === frame.seriesId);
        assert(['retrospective_ready','opening_history_below_threshold'].includes(frame.status),'unexpected Elo disposition');
      }
      const hits = [];
      for (const [source,ids] of Object.entries(sources)) {
        const mapIds = m.mapIds.filter(id => ids.mapIds.has(id));
        const series = ids.openDotaSeriesIds.has(m.seriesId), meeting = ids.pandaScoreMeetingIds.has(m.meetingId);
        if (series || meeting || mapIds.length) hits.push({source,series,meeting,mapIds});
      }
      let status = classify(m,noHits,cutoff);
      if (hits.length && status !== 'technical') status = 'exposed';
      if (status === 'metadata_candidate') {
        assert(frame, 'missing frozen Elo disposition');
        status = frame.status === 'retrospective_ready' ? 'no_recorded_overlap' : frame.status;
      }
      rows.push({editionId:edition.editionId,meetingId:m.meetingId,seriesId:m.seriesId,mapIds:m.mapIds,
        priorStatus:m.status,frameStatus:frame?.status ?? null,status,hits});
    }
  }
  assert(frames.every(f => meetings.has(f.meetingId)));
  return rows;
}

export function capacity(rows, policy) {
  const possible = rows.filter(r => r.status === 'no_recorded_overlap');
  const eligibleUpper = rows.filter(r => !['technical','exposed','outside_cutoff'].includes(r.status)).length;
  const coverage = denominator => ({
    denominator,ratio:denominator ? possible.length/denominator : null,
    required:Math.max(policy.minimumSeriesPerFormat,Math.ceil(policy.minimumCoverage*denominator))
  });
  return {played:rows.length, possible:possible.length, representedEditions:new Set(possible.map(r => r.editionId)).size,
    states:Object.fromEntries([...Map.groupBy(rows,r => r.status)].map(([k,v]) => [k,v.length])),
    allPlayed:coverage(rows.length), afterDocumentedExclusions:coverage(eligibleUpper)};
}

export async function capacitySources(projections) {
  const [panel,manifest,shared,localDb,mapIndex] = await Promise.all(
    ['panel','manifest','shared','localDb','mapIndex'].map(key => pinned(...pins[key])));
  const frozen = await frozenExposures();
  assert.equal(sha(JSON.stringify(Object.fromEntries(fields.map(k => [k,[...frozen[k]].sort()])))),panel.unionInventorySha256);
  const sources = {frozen,shared:sets(shared.inventory),pc1Database:sets(localDb.inventory),
    sharedMapIndex:sets({mapIds:mapIndex.mapIds}),
    background:sets({mapIds:Object.keys(manifest.backgroundMaps),
      openDotaSeriesIds:Object.values(manifest.backgroundMaps).map(m => m.seriesId)})};
  for (const [name,inv] of Object.entries(projections)) sources['pc1_'+name] = sets(inv);
  // The model-development archives contain results even for maps omitted from the final fit.
  for (const [i,ref] of manifest.inventories.entries()) {
    const bytes = await readFile(ref.file);
    assert.equal(sha(bytes),ref.sha256);
    const {source} = JSON.parse(ref.file.endsWith('.gz') ? gunzipSync(bytes) : bytes);
    sources['developmentInventory'+i] = sets({mapIds:source.candidates.map(c => c.matchId),
      openDotaSeriesIds:source.aliases.filter(a => a.provider === 'opendota').map(a => a.providerSeriesId),
      pandaScoreMeetingIds:source.aliases.filter(a => a.provider === 'pandascore').map(a => a.providerSeriesId)});
  }
  return {sources,panel,shared};
}

async function run(projections) {
  const {sources,panel,shared} = await capacitySources(projections);
  const [frames,policy] = await Promise.all([pinned(...pins.frames),pinned(...pins.policy)]);
  assert.equal(frames.manifestSha,pins.manifest[1]);
  assert.equal(policy.scope.completedBefore,panel.cutoff);
  assert(panel.revisions.every(revision => shared.revisions.includes(revision)));
  const editions = reports.map(([id,slug]) => {
    const e = panel.historical.find(e => e.editionId === id);
    assert(e && !policy.scope.excludedDevelopmentEditionIds.includes(id));
    return {...e,slug};
  });
  const rows = auditRows(editions,frames.rows,sources,panel.cutoff);
  assert.equal(rows.filter(r => r.frameStatus === 'retrospective_ready').length,114);
  const totals = capacity(rows,policy.evaluation);
  return {format:'bo3-historical-exposure-capacity-v1',pins,pc1Files,registryObservedAt:shared.observedAt,
    registryRevisions:shared.revisions, frozenUnionSha256:panel.unionInventorySha256, cutoff:panel.cutoff,
    minimumSeries:policy.evaluation.minimumSeriesPerFormat,minimumEditions:policy.evaluation.minimumEventsPerFormat,
    minimumCoverage:policy.evaluation.minimumCoverage, totals,editions:editions.map(e => ({
      editionId:e.editionId,name:e.name,...capacity(rows.filter(r => r.editionId === e.editionId),policy.evaluation)})),rows,
    completeGlobalInventory:panel.completeGlobalInventory, independentlyAdmitted:0, registrationPerformed:false,
    targetOutcomesRead:false};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, input, output, ...rest] = process.argv.slice(2);
  assert(output && !rest.length && ['project','audit'].includes(action));
  const result = action === 'project' ? await localIndexes(input) :
    await run(await pinned(input,'ac811d9a67f7fe0896e097c1b219fe81a6f74f0700b847036f2ab3e9c5484efe'));
  const bytes = JSON.stringify(result,null,2)+'\n';
  await writeFile(output,bytes,{flag:'wx'});
  console.log(sha(bytes), result.totals ?? '');
}
