// Read-only ACL China preflight. Only inventory keys and hashes leave the registry.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,readSnapshot,sha} from '../research-inputs.mjs';
import {exposureSnapshot,readSharedExposure} from '../shared-exposure.mjs';
import {h2R4Sha256,readR4} from '../h2-screen-sources.mjs';
import {preview} from './exclusion-preview.mjs';

const previewSha = '752f044b50e20e8b3640ae3444aa6aebe5f91e0d4baf0fc131b190ba68d9314c';
const pc2Sha = '2c0d2d4b3ee957a2f71bde3a12d3f57fd9f7da541eb5c46bbdfbb5198660103a';
const baseline = '68c7cba114900c641b9c3a3f576c593a9ab8364c9c26f09892d4609845efa25c';
const fields = ['mapIds','openDotaSeriesIds','pandaScoreMeetingIds'];
const knownSeries = ['1091063','1093357','1093773'];
const dl30Revision = '404e280d6de577a93cc7653e37da4579a6b9cdc749e83af346a111a64e78d7b4';

export function exclusions(report,inventory) {
  const missing = {}, existing = {};
  for (const field of fields) {
    assert(Array.isArray(inventory[field]),'incomplete_inventory');
    const known = new Set(inventory[field]);
    existing[field] = report.proposed[field].filter(value=>known.has(value));
    missing[field] = report.proposed[field].filter(value=>!known.has(value));
  }
  assert.deepEqual(existing,{mapIds:[],openDotaSeriesIds:knownSeries,pandaScoreMeetingIds:[]},
    'acl_intersection_changed');
  assert(report.siblings.every(m=>inventory.mapIds.includes(m)),'acl_sibling_missing');
  return {existing,missing};
}

// R4 is a historical exclusion list, not a feed snapshot. A key present only
// there is still missing from the shared feed. Never subtract it twice.
export function checkH2(report,r4,dl30) {
  const wanted = {...report.proposed,mapIds:[...report.proposed.mapIds,...report.siblings]};
  for (const field of fields) {
    assert(Array.isArray(r4[field]) && Array.isArray(dl30[field]),'incomplete_h2_metadata');
    const known = new Set(r4[field]);
    assert(wanted[field].every(value=>!dl30[field].includes(value)),'dl30_overlap');
    assert(wanted[field].every(value=>known.has(value)===(field!=='pandaScoreMeetingIds')),
      'h2_overlap_changed');
  }
  return {r4MapHits:wanted.mapIds.length,r4OpenDotaHits:wanted.openDotaSeriesIds.length,
    r4PandaScoreHits:0,dl30Hits:0};
}

export async function inspectRegistry(client,report) {
  const {rows:[status]} = await client.query(`
    SELECT current_database() AS database_name,
      current_setting('transaction_read_only') = 'on' AS read_only,
      NOT EXISTS (SELECT FROM public.research_exposure_snapshots
        WHERE sha256 <> encode(sha256(convert_to(snapshot_text,'UTF8')),'hex')) AS hashes_ok,
      EXISTS (SELECT FROM public.research_artifacts WHERE sha256=$1
        AND sha256=encode(sha256(body),'hex')) AS pc2_verified,
      to_regclass('public.research_cohort_claims') IS NOT NULL AS claims_table,
      to_regclass('public.research_cohort_receipts') IS NOT NULL AS receipts_table`,[pc2Sha]);
  assert(status.database_name==='dota_registry' && status.read_only,'wrong_registry_or_mode');
  assert(status.hashes_ok && status.pc2_verified,'registry_evidence_changed');
  // The reviewed deployment has neither table. A migration requires a fresh claims check.
  assert(!status.claims_table && !status.receipts_table,'cohort_schema_changed');
  const state = await readSharedExposure(client);
  assert.equal(sha(state.revisions.join('\n')),baseline,'registry_revisions_changed');
  const r4 = await readR4(client);
  assert(r4 && sha(r4)===h2R4Sha256,'r4_evidence_changed');
  const {rows:[dl30]} = await client.query(
    "SELECT snapshot_text::jsonb->'inventory' AS inventory FROM public.research_exposure_snapshots WHERE sha256=$1",
    [dl30Revision]);
  assert(dl30,'dl30_revision_missing');
  return {...state,h2:checkH2(report,JSON.parse(r4),dl30.inventory)};
}

async function prepare(report,state) {
  const {existing,missing} = exclusions(report,state.inventory);
  const inputs = {preview:previewSha,pc2Report:pc2Sha,baseline,h2R4:h2R4Sha256,dl30Revision,
    adapter:sha(await readFile(new URL(import.meta.url)))};
  const snapshot = await exposureSnapshot('series-review',inputs,missing);
  return {
    format:'acl-exclusion-preflight-v1',leagueId:report.leagueId,observedAt:state.observedAt,
    inputs,revisions:state.revisions.length,
    before:Object.fromEntries(fields.map(f=>[f,state.inventory[f].length])),
    existing,missing,h2:state.h2,proposedSnapshotSha256:sha(snapshot),
    registrationPerformed:false,protocolsRead:false
  };
}

async function main() {
  assert.equal(process.argv.length,3,'expected_metadata_directory');
  const frozen = await pinned('docs/evidence/acl-exclusion-preview.json',previewSha);
  assert.deepEqual(await preview(process.argv[2]),frozen,'preview_changed');
  const state = await readSnapshot(process.env.RESEARCH_DATABASE_URL,client=>inspectRegistry(client,frozen),
    {connectionTimeoutMillis:6000,statement_timeout:30000});
  console.log(JSON.stringify(await prepare(frozen,state),null,2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  main().catch(error=>{
    const code = error.code==='ERR_ASSERTION' && /^[a-z_]+$/.test(error.message)
      ? error.message : 'check_failed';
    console.error('acl_exclusion_preflight_stopped',code);
    process.exitCode=1;
  });
}
