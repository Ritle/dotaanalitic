import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {withRegistry} from '../../../apps/api/dist/modules/lineup-sync/transport.js';
import {sha} from '../../research/research-inputs.mjs';
import {CompiledQuery} from '../../../packages/db/dist/index.js';
import {registrySources} from './bootstrap.mjs';

export async function auditBootstrap(db){
 const {rows:[state]}=await db.query(`SELECT current_database() AS name,clock_timestamp() AS now,
  to_regclass('public.research_cohort_claims') AS claims,to_regclass('public.research_cohort_receipts') AS receipts`);
 assert(state.name==='dota_registry','wrong_registry');
 const {rows:revisions}=await db.query('SELECT sha256 FROM research_exposure_snapshots ORDER BY sha256 COLLATE "C"');
 const sources=[];
 for(const pin of registrySources){
  // Project only membership and scope inside PostgreSQL. No outcome, feature,
  // probability, or other protected report field leaves the database.
  const {rows:[row]}=await db.query(`WITH source AS MATERIALIZED (
   SELECT sha256,stored_at,convert_from(body,'UTF8')::jsonb AS doc FROM research_artifacts WHERE sha256=$1
  ) SELECT sha256,stored_at,doc->>'format' AS format,doc->>'status' AS status,
   doc#>'{window,editionIds}' AS league_ids,
   CASE WHEN $2='dl30-playoff-bo3-registration-v1' THEN
    (SELECT jsonb_agg(s->>'id') FROM jsonb_array_elements(doc->'slots') s)
    ELSE doc->'slots' END AS meeting_ids,
   CASE WHEN $2 IN ('four-edition-midpoint-bo3-registration-v1','wallachia-historical-bo3-registration-v1')
   THEN (SELECT jsonb_agg(jsonb_build_object('leagueId',r->>'edition','seriesId',r->>'seriesId',
    'meetingId',r->>'pandaScoreMeetingId','mapIds',r->'mapIds')) FROM jsonb_array_elements(doc->'rows') r)
   ELSE NULL END AS bindings FROM source`,[pin.sha256,pin.format]);
  assert(row?.format===pin.format,'legacy_source_unavailable');
  sources.push({sha256:row.sha256,storedAt:row.stored_at.toISOString(),format:row.format,
   status:row.status,leagueIds:row.league_ids,meetingIds:row.meeting_ids,bindings:row.bindings});
 }
 const {rows:headers}=await db.query(`WITH headers AS MATERIALIZED (
  SELECT sha256,octet_length(body) AS bytes,
   (regexp_match(encode(substring(body from 1 for 4096),'escape'),
    '"format"[[:space:]]*:[[:space:]]*"([a-zA-Z0-9_-]+)"'))[1] AS format_hint FROM research_artifacts
 ) SELECT sha256,bytes,format_hint FROM headers WHERE format_hint ~ '(registr|reserv|cohort|hold|proposal|policy)'
 ORDER BY sha256 COLLATE "C"`);
 // This discovery is intentionally not an exhaustive audit. Late format fields,
 // unnamed nonstandard artifacts and local legacy writers require separate review.
 return {format:'history-protection-registry-audit-v1',checkedAt:state.now.toISOString(),
  claimsInstalled:Boolean(state.claims),receiptsInstalled:Boolean(state.receipts),
  exposureRevisions:revisions.map(r=>r.sha256),sources,
  headerDiscovery:{prefixBytes:4096,exhaustive:false,candidates:headers}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [output,...extra]=process.argv.slice(2);assert(output&&!extra.length,'output_required');
  const url=process.env.RESEARCH_DATABASE_URL;assert(url,'registry_required');
  const report=await withRegistry(url,process.env.LINEUP_SYNC_SSH_DIR,db=>db.transaction()
   .setIsolationLevel('repeatable read').execute(async tx=>{
    await tx.executeQuery(CompiledQuery.raw('SET TRANSACTION READ ONLY'));
    return auditBootstrap({query:(text,params=[])=>tx.executeQuery(CompiledQuery.raw(text,params))});
   }));
  const bytes=JSON.stringify(report)+'\n';await writeFile(output,bytes,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(bytes),sources:report.sources.length,exposures:report.exposureRevisions.length,
   headerCandidates:report.headerDiscovery.candidates.length,exhaustive:false}));
 }catch{console.error('Не удалось сверить защиту истории: проверьте доступ к реестру, источники и новый путь отчёта.');process.exitCode=1;}
}
