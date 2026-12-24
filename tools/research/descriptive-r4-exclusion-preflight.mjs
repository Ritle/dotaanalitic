// Read-only preflight for the reviewed R4 player-history gap. Never imports a map.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {id} from './exposure-ledger-core.mjs';
import {h2R4Sha256,readR4} from './h2-screen-sources.mjs';
import {pinned,readSnapshot,sha} from './research-inputs.mjs';
import {exposureSnapshot,readSharedExposure} from './shared-exposure.mjs';
import {review as reviewHistory} from './descriptive-r4-history.mjs';
import {review as reviewMeetings} from './descriptive-r4-meetings.mjs';

const meetingSha='ad82171ff68a25677a2d2e136f7fcfe701e4b93a69a40f2f7670f76d02ffa630';
const dl30Revision='404e280d6de577a93cc7653e37da4579a6b9cdc749e83af346a111a64e78d7b4';
const reportPath='docs/evidence/descriptive-r4-exclusion-preflight-20261224.json';
const fields=['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const counts=inventory=>Object.fromEntries(fields.map(k=>[k,inventory[k].length]));
const ordered=values=>[...new Set(values.map(id))].sort();

export async function replayScope(privateDir,receiptDir) {
  const review=await pinned('docs/evidence/descriptive-r4-meetings-20261224.json',meetingSha);
  const history=await pinned('docs/evidence/descriptive-r4-history-20261224.json',review.historySha);
  const {registry}=await pinned('docs/evidence/descriptive-r4-meeting-inputs-20261224.json',review.inputsSha);
  assert.deepEqual(await reviewHistory(privateDir,receiptDir),history,'history_changed');
  assert.deepEqual(await reviewMeetings(privateDir,join(receiptDir,'h2-screen-sources')),review,'meetings_changed');
  return {review,history,registry};
}

export function checkedKeys({review,history}) {
  assert(review.risks.length===0 && review.registrationAllowed===false &&
    review.protocolReadAllowed===false && review.publicationAllowed===false,'review_changed');
  const selected=review.decisions.filter(d=>d.status==='preview');
  const maps=selected.flatMap(d=>d.mapIds);
  const series=selected.map(d=>d.series);
  assert(selected.length===14 && maps.length===34 && ordered(maps).length===34 &&
    ordered(series).length===14,'invalid_selection');
  for(const d of selected) {
    const matches=history.groups.filter(g=>g.series===d.series);
    assert(matches.length===1 && matches[0].league===d.league && matches[0].siblings.length===0 &&
      ['candidate','review_edition'].includes(matches[0].status) && !matches[0].reasons.length,'series_not_cleared');
    assert.deepEqual(d.mapIds,matches[0].mapIds,'incomplete_series');
    if(matches[0].status==='review_edition')
      assert(d.league==='19944' && Date.parse(d.start)>=Date.parse(review.eplWindow.until),'h3_overlap');
  }
  const keys={mapIds:ordered(maps),openDotaSeriesIds:ordered(series),pandaScoreMeetingIds:[]};
  assert.deepEqual(review.preview,keys,'preview_changed');
  return keys;
}

export function difference(keys,inventory,r4,dl30) {
  const missing={},existing={},r4OnlyBefore={},r4OnlyAfter={};
  for(const k of fields) {
    for(const input of [inventory,r4,dl30]) assert(Array.isArray(input?.[k]),'incomplete_inventory');
    const known=new Set(inventory[k]),historical=new Set(r4[k]),protectedIds=new Set(dl30[k]);
    assert(keys[k].every(v=>!protectedIds.has(v)),'dl30_overlap');
    assert(keys[k].every(v=>historical.has(v)),'outside_r4');
    existing[k]=keys[k].filter(v=>known.has(v));
    missing[k]=keys[k].filter(v=>!known.has(v));
    r4OnlyBefore[k]=[...historical].filter(v=>!known.has(v)).length;
    r4OnlyAfter[k]=r4OnlyBefore[k]-missing[k].length;
  }
  // With the pinned baseline, even one unexpected shared key requires a new review.
  assert(fields.every(k=>existing[k].length===0),'shared_intersection_changed');
  const before=counts(inventory);
  const projected=Object.fromEntries(fields.map(k=>[k,before[k]+missing[k].length]));
  return {before,existing,missing,projected,r4Hits:counts(keys),dl30Hits:0,r4OnlyBefore,r4OnlyAfter};
}

export async function inspectRegistry(client,registry) {
  const {rows:[status]}=await client.query(`
    SELECT current_database() AS db,current_setting('transaction_read_only')='on' AS read_only,
      NOT EXISTS(SELECT FROM public.research_exposure_snapshots
        WHERE sha256<>encode(sha256(convert_to(snapshot_text,'UTF8')),'hex')) AS hashes_ok,
      to_regclass('public.research_cohort_claims') IS NOT NULL AS claims,
      to_regclass('public.research_cohort_receipts') IS NOT NULL AS receipts`);
  assert(status.db==='dota_registry' && status.read_only,'wrong_registry_or_mode');
  assert(status.hashes_ok && !status.claims && !status.receipts,'registry_evidence_changed');
  const state=await readSharedExposure(client);
  assert(state.revisions.length===registry.snapshots &&
    sha(state.revisions.join('\n'))===registry.revisionSetSha256,'registry_revisions_changed');
  const raw=await readR4(client);
  assert(raw && sha(raw)===h2R4Sha256,'r4_changed');
  const r4=JSON.parse(raw);
  const {rows:[dl30]}=await client.query(
    "SELECT snapshot_text::jsonb->'inventory' AS inventory FROM public.research_exposure_snapshots WHERE sha256=$1",
    [dl30Revision]);
  assert(dl30 && state.revisions.includes(dl30Revision),'dl30_missing');
  return {...state,r4,dl30:dl30.inventory};
}

export async function prepare(scope,state) {
  const diff=difference(checkedKeys(scope),state.inventory,state.r4,state.dl30);
  const inputs={meetings:meetingSha,history:scope.review.historySha,meetingInputs:scope.review.inputsSha,
    baseline:scope.registry.revisionSetSha256,h2R4:h2R4Sha256,dl30Revision,
    adapter:sha(await readFile(new URL(import.meta.url)))};
  const snapshot=await exposureSnapshot('series-review',inputs,diff.missing);
  return {format:'descriptive-r4-exclusion-preflight-v1',inputs,revisions:state.revisions.length,
    ...diff,proposedSnapshotSha256:sha(snapshot),registrationPerformed:false,protocolsRead:false};
}

export async function preflight(privateDir,receiptDir) {
  const scope=await replayScope(privateDir,receiptDir);
  const read=()=>readSnapshot(process.env.RESEARCH_DATABASE_URL,client=>inspectRegistry(client,scope.registry),
    {connectionTimeoutMillis:6000,statement_timeout:30000});
  const first=await read();
  const proposal=await prepare(scope,first);
  const second=await read();
  assert.deepEqual(await prepare(scope,second),proposal,'registry_changed_during_preflight');
  return {...proposal,observedAt:[first.observedAt,second.observedAt]};
}

async function main() {
  const [privateDir,receiptDir,mode,...extra]=process.argv.slice(2);
  assert(privateDir && receiptDir && (!mode||mode==='--verify') && !extra.length,'expected_metadata_directories');
  const report=await preflight(privateDir,receiptDir);
  if(!mode) return console.log(JSON.stringify(report,null,2));
  const saved=JSON.parse(await readFile(reportPath,'utf8'));
  assert.deepEqual({...report,observedAt:saved.observedAt},saved,'proposal_changed');
  console.log(JSON.stringify({verified:true,observedAt:report.observedAt,sha256:report.proposedSnapshotSha256}));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  main().catch(error=>{
    const code=error.code==='ERR_ASSERTION' && /^[a-z_]+$/.test(error.message)?error.message:'check_failed';
    console.error('r4_preflight_stopped',code);
    process.exitCode=1;
  });
