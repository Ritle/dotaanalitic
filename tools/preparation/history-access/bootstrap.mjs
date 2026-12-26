import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {sha} from '../../research/research-inputs.mjs';
import {editionScopeSources} from '../../research/bo3-fresh-paired-screen.mjs';
import {reviewedBindings,reviewSha,dl30Reservation} from '../../research/dl30-playoff-exposure.mjs';
import {policySchema} from './policy.mjs';

const id=x=>typeof x==='string'&&/^[1-9]\d{0,18}$/.test(x)&&BigInt(x)<=9223372036854775807n;
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const unique=values=>[...new Set(values)].sort();
const ids=values=>{assert(Array.isArray(values)&&values.every(id),'invalid_guard_ids');return unique(values);};
const iso=x=>{assert(typeof x==='string'&&new Date(x).toISOString()===x,'invalid_guard_clock');return x;};
const keys=(value,allowed)=>assert(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>allowed.includes(k)),'unexpected_metadata_field');

// Metadata projections only. These are legacy holds, not new independent cohorts.
export const registrySources=[
 {sha256:'040a8de57c9fb4b5a7c0de5c208af4c18b358bf822cf33f4221ded6f171e4bbe',format:'four-edition-midpoint-bo3-registration-v1'},
 {sha256:'eb5b489664890ac9d5d80efc81963394b05183c4ee5997d95d39e9a4b4ca6a3c',format:'wallachia-historical-bo3-registration-v1'},
 {sha256:'11f9c1efd6ce0b633d32fae1d855ef2a71b039c6a46ec7a1ae1da82a43e9097c',format:'dl30-playoff-bo3-registration-v1'},
 {sha256:dl30Reservation,format:'h2-shared-series-reservation-v1'},
];

export async function localSources(){
 const sources=[];
 for(const [key,[path,pin]] of Object.entries(editionScopeSources)){
  const bytes=await readFile(new URL('../../../'+path,import.meta.url));
  assert.equal(sha(bytes),pin,'legacy_source_changed');
  const data=JSON.parse(bytes);
  const leagueIds=key==='historical'?data.primaryEditions:(key==='holds'?data.holds:data.editions).map(r=>r.leagueId);
  sources.push({key,sha256:pin,path,kind:'league_scope',leagueIds:ids(leagueIds)});
 }
 for(const [key,path,format,kind] of [
  ['january','docs/evidence/h2-january-joint-window-owner-selection-20261211.json','h2-joint-window-owner-selection-v1','pending_window'],
  ['dl30','tools/research/dl30-playoff-bo3-policy.json','dl30-playoff-bo3-prospective-v1','meeting_scope']]){
  const bytes=await readFile(new URL('../../../'+path,import.meta.url)),data=JSON.parse(bytes);
  assert.equal(data.format,format,'unexpected_legacy_format');
  if(kind==='pending_window'){
   assert(data.status==='selected_pending_registration'&&data.registrationPerformed===false,'pending_scope_changed');
   sources.push({key,path,sha256:sha(bytes),kind,from:iso(data.proposedWindow.fromInclusive),until:iso(data.proposedWindow.untilExclusive)});
  }else sources.push({key,path,sha256:sha(bytes),kind,meetingIds:ids(data.slots),leagueIds:['20635']});
 }
 // Preserve the existing conservative guards; this is not new event-ID evidence.
 sources.push({key:'existing-league-guards',path:'tools/preparation/vps/history-fill/audit-registry.mjs',
  sha256:sha(await readFile(new URL('../vps/history-fill/audit-registry.mjs',import.meta.url))),
  kind:'league_scope',leagueIds:['20208','20635']});
 return {sources,bindings:reviewedBindings(),bindingsSha256:reviewSha};
}

export function prepareBootstrap(local,registry,now){
 iso(now);assert(registry?.format==='history-protection-registry-audit-v1','invalid_registry_audit');
 keys(registry,['format','checkedAt','claimsInstalled','receiptsInstalled','exposureRevisions','sources','headerDiscovery']);
 assert(typeof registry.claimsInstalled==='boolean'&&typeof registry.receiptsInstalled==='boolean','invalid_registry_state');
 iso(registry.checkedAt);
 assert(Date.parse(now)>=Date.parse(registry.checkedAt)&&Date.parse(now)-Date.parse(registry.checkedAt)<3600000,'registry_audit_not_current');
 assert(Array.isArray(registry.sources)&&registry.sources.length===registrySources.length,'missing_legacy_registrations');
 assert(Array.isArray(registry.exposureRevisions)&&registry.exposureRevisions.length&&registry.exposureRevisions.every(digest),'invalid_exposure_inventory');
 const refs=[],leagues=[],series=[],bindings=[],windows=[];
 const addBinding=row=>{
  assert(id(row.seriesId)&&Array.isArray(row.mapIds)&&row.mapIds.length&&row.mapIds.every(id),'unresolved_native_binding');
  if(row.meetingId!==null)assert(id(row.meetingId),'invalid_meeting_id');
  bindings.push({meetingId:row.meetingId,seriesId:row.seriesId,mapIds:ids(row.mapIds)});series.push(row.seriesId);
 };
 for(const s of local.sources){
  assert(digest(s.sha256),'invalid_source_sha');refs.push(s.sha256);
  if(s.kind==='league_scope'||s.kind==='meeting_scope')leagues.push(...ids(s.leagueIds));
  else{assert(s.kind==='pending_window'&&iso(s.from)<iso(s.until),'invalid_pending_window');windows.push({from:s.from,until:s.until,leagueIds:[]});}
 }
 assert(digest(local.bindingsSha256),'invalid_bindings_sha');refs.push(local.bindingsSha256);
 const expectedMeetings=ids(local.sources.filter(s=>s.kind==='meeting_scope').flatMap(s=>s.meetingIds));
 const found=new Set();
 for(const row of local.bindings.filter(b=>expectedMeetings.includes(b.slot))){
  assert(!found.has(row.slot),'duplicate_meeting_binding');found.add(row.slot);
  addBinding({meetingId:row.slot,seriesId:row.seriesId,mapIds:row.mapIds});
 }
 assert(expectedMeetings.every(id=>found.has(id)),'missing_meeting_binding');
 for(const pin of registrySources){
  const rows=registry.sources.filter(r=>r.sha256===pin.sha256);assert.equal(rows.length,1,'missing_legacy_source');
  const s=rows[0];keys(s,['sha256','storedAt','format','status','leagueIds','meetingIds','bindings']);
  assert.equal(s.format,pin.format,'legacy_format_changed');refs.push(s.sha256);
  if(pin.format==='h2-shared-series-reservation-v1'||pin.format==='dl30-playoff-bo3-registration-v1'){
   assert(ids(s.meetingIds).every(id=>found.has(id)),'unbound_legacy_meeting');
  }else{
   assert(s.status==='registered','legacy_registration_state_changed');
   leagues.push(...ids(s.leagueIds));
   for(const row of s.bindings){
    keys(row,['leagueId','seriesId','meetingId','mapIds']);
    assert(s.leagueIds.includes(row.leagueId),'legacy_binding_outside_scope');
    addBinding(row);
   }
  }
 }
 // Never discard one side of conflicting provider links during consolidation.
 const maps=new Map(),meetings=new Map();
 for(const row of bindings){
  if(row.meetingId!==null){assert(!meetings.has(row.meetingId)||meetings.get(row.meetingId)===row.seriesId,'conflicting_meeting_series');meetings.set(row.meetingId,row.seriesId);}
  for(const map of row.mapIds){assert(!maps.has(map)||maps.get(map)===row.seriesId,'conflicting_map_series');maps.set(map,row.seriesId);}
 }
 const blockers=['legacy_source_inventory_requires_review','legacy_writer_cutover_required'];
 if(!registry.claimsInstalled||!registry.receiptsInstalled)blockers.push('protection_registry_unavailable');
 const policy=policySchema.parse({format:'history-access-policy-v1',reviewedAt:now,
  expiresAt:new Date(Date.parse(now)+86400000).toISOString(),coverageComplete:false,sourceRefs:unique(refs),
  protectedMaps:[],protectedSeries:unique(series),protectedLeagues:unique(leagues),protectedWindows:windows});
 const normalizedBindings=[...new Map(bindings.map(r=>[JSON.stringify(r),r])).values()]
  .sort((a,b)=>a.seriesId.localeCompare(b.seriesId)||String(a.meetingId).localeCompare(String(b.meetingId)));
 return {format:'history-protection-bootstrap-v1',preparedAt:now,status:'blocked',blockers,
  inputSha256:{local:sha(JSON.stringify(local)),registry:sha(JSON.stringify(registry))},
  exposureRevisions:unique(registry.exposureRevisions),policyCandidate:policy,bindings:normalizedBindings,
  pendingWindowsAreRegistrations:false,registrationPerformed:false,admissionAllowed:false,
  counts:{leagues:policy.protectedLeagues.length,series:policy.protectedSeries.length,maps:maps.size,
   meetings:meetings.size,pendingWindows:windows.length,sourceRefs:policy.sourceRefs.length}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [input,output,...extra]=process.argv.slice(2);assert(input&&output&&!extra.length,'arguments_required');
  const bytes=await readFile(input);assert(bytes.length<=4194304,'audit_too_large');
  const audit=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  const report=prepareBootstrap(await localSources(),audit,new Date().toISOString());
  report.generatorSha256=sha(await readFile(new URL('./bootstrap.mjs',import.meta.url)));
  const content=JSON.stringify(report)+'\n';await writeFile(output,content,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(content),status:report.status,counts:report.counts,blockers:report.blockers}));
 }catch{console.error('Не удалось подготовить защиту истории: проверьте источники, сроки и новый путь отчёта.');process.exitCode=1;}
}
