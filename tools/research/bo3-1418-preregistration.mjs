import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,mkdtemp,readFile,rename,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {gunzipSync} from 'node:zlib';

const run=promisify(execFile);
const parent='.tools/epl-monitor-preparation/';
const sourceCommit='bf30e52f00e450baae3accc695cfd78e7eca3779';
const historySha='90dc15da34a95ed57618ceedc598d942243a94f7f02f3f96df7e3da73eff2046';
const r2Sha='bafee7d5ad05a0d2a0d1a1eefd98820abd101f350627cadd0210deb8253fcdc1';
const screenSha='77ce3f12665a83f41f47d4388c93849642b25bdd90942c8508af92cf90e82117';
const calendarSha='1e95b652b5a8eb7acab39700a3dcecf6df0bf31777464ac58206113c711b5afa';
const priorSha='43170e13060a46978345ed36d40d875bd66b80f66e1844f7773723238dee0224';
const sharedSha='b68a44367bf7774681b8b0d713573bb4e7ac8757aade025a501b438140718f35';
const localReviewSha='35e6b362a957485552696b869d49f95f1db114e7aa8df05533b14bf2f7427ef6';
const eplSha='808637f5d9e87fcf255151cfd7256aa4077c2298b97901ce3a297d5f393c20ba';
const dlSha='a19c52680ea6d338726f7098777099d57d443f9d6b831fa75bed110d67712e0d';
const directPolicySha='2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f';
const model='player-history-weighted-elo-bo3-v1';
export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const isSha=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const isId=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value)&&BigInt(value)<=9223372036854775807n;
const binary=(name,path,expected)=>({name,path,kind:'input',expected});
const source=(name,path,expected)=>({name,path,kind:'git',expected});
const compiled=(name,path)=>({name,path,kind:'compiled_reference'});
const specs=[
  binary('history.json.gz',parent+'epl-bo3-history-candidate-'+historySha+'.json.gz',historySha),
  binary('r2-reference.json.gz','.tools/dl30-playoff-history-r2.gz',r2Sha),
  binary('window-screen.json',parent+'bo3-1418-window-screen-'+screenSha+'.json',screenSha),
  binary('calendar.json',parent+'bo3-1418-future-calendar-'+calendarSha+'.json',calendarSha),
  binary('prior-calendar.json',parent+'year-end-bo3-calendar-'+priorSha+'.json',priorSha),
  binary('shared-exclusions.json',parent+'bo3-1418-shared-exclusions-'+sharedSha+'.json',sharedSha),
  source('local-exclusion-review.json','docs/evidence/s3-09-series-exposure-review-r2.json',localReviewSha),
  binary('epl-r2-cohort.json','docs/evidence/epl-play-in-bo3-cohort-20261209.json',eplSha),
  source('dl30-r2-policy.json','tools/research/dl30-playoff-bo3-policy.json',dlSha),
  source('direct-bo3-gate.json','docs/evidence/s3-09-direct-elo-bo3-spec.json',directPolicySha),
  source('weighted-bo3-contract.md','docs/S3_09_BO3_PLAYER_HISTORY_CONTRACT.md'),
  source('score-entry.mjs','tools/research/bo3-canonical-elo-development.mjs'),
  source('weighting.mjs','tools/research/bo3-player-history-contract.mjs'),
  source('rolling.mjs','tools/research/bo3-rolling-core.mjs'),
  source('identity-reference.mjs','tools/research/canonical-opening-history.mjs'),
  source('calendar-screen.mjs','tools/research/bo3-future-window-screen.mjs'),
  source('synthetic-rehearsal.mjs','tools/research/bo3-window-rehearsal.mjs'),
  source('lockfile.yaml','pnpm-lock.yaml'),
  compiled('v1-candidate.js','packages/prediction/dist/v1-candidate.js'),
  compiled('v1-features.js','packages/prediction/dist/v1-features.js'),
  compiled('v1-quality-policy.js','packages/prediction/dist/v1-quality-policy.js'),
  compiled('v1-integrity.js','packages/prediction/dist/v1-integrity.js'),
];
const manifestName='manifest.json';
const format='bo3-1418-preregistration-draft-v1';

function utc(value){
  assert(typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value,'invalid_utc_clock');
  return BigInt(Date.parse(value))*1000n;
}
function micros(value){
  assert(typeof value==='string'&&/^[1-9]\d{0,19}$/.test(value),'invalid_history_time');
  return BigInt(value);
}
export function summarizeHistory(history,expectedMaps,expectedR2) {
  assert.equal(history.format,'epl-bo3-history-candidate-v2','unexpected_history_format');
  assert.equal(history.usage,'future-window-preparation','unexpected_history_usage');
  assert.equal(history.r2?.sha256,expectedR2,'r2_reference_mismatch');
  assert.equal(history.maps?.length,expectedMaps,'unexpected_map_count');
  const cutoff=utc(history.evidenceCutoff);
  assert(utc(history.r2.frozenAt)<cutoff,'r2_cutoff_order');
  assert(Array.isArray(history.identities),'missing_identity_evidence');
  const owners=new Map();
  for (const x of history.identities) {
    assert(x.provider==='opendota'&&x.status==='verified'&&isId(x.externalAccountId)&&isId(x.playerId),
      'invalid_history_identity');
    assert(utc(x.fetchedAt)<cutoff,'identity_at_or_after_cutoff');
    const old=owners.get(x.externalAccountId);
    assert(!old||old===x.playerId,'conflicting_history_identity');
    owners.set(x.externalAccountId,x.playerId);
  }
  const seen=new Set(),series=new Set();
  for (const m of history.maps) {
    assert(isId(m.matchId)&&!seen.has(m.matchId),'invalid_or_duplicate_map_id');
    seen.add(m.matchId);
    assert(m.isPro===true&&typeof m.teamAWon==='boolean'&&/^opendota:[1-9]\d{0,18}$/.test(m.seriesKey),'invalid_history_map');
    const end=micros(m.completedAtUs);
    assert(micros(m.startedAtUs)<end&&end<=micros(m.labelVerifiedAtUs)&&
      [end,micros(m.labelVerifiedAtUs),micros(m.fetchedAtUs)].every(t=>t<cutoff),'history_at_or_after_cutoff');
    assert(Array.isArray(m.teamA)&&m.teamA.length===5&&Array.isArray(m.teamB)&&m.teamB.length===5,'invalid_history_sides');
    const players=[...m.teamA,...m.teamB];
    assert(players.every(p=>owners.get(p.accountId)===p.playerId&&isId(p.playerId))&&
      new Set(players.map(p=>p.playerId)).size===10&&new Set(players.map(p=>p.accountId)).size===10,'unverified_history_lineup');
    series.add(m.seriesKey);
  }
  return {evidenceCutoff:history.evidenceCutoff,maps:seen.size,nativeSeries:series.size,verifiedAccountLinks:owners.size};
}
export function assertDraft(manifest) {
  assert.equal(manifest.format,format,'unexpected_manifest_format');
  assert.equal(manifest.status,'draft_no_eligible_slot','draft_status_required');
  assert.equal(manifest.registeredAt,null,'real_registration_forbidden');
  assert.deepEqual(manifest.slots,[],'real_slots_forbidden');
  assert.deepEqual(manifest.window,{stageIds:[],from:null,until:null,assessmentAt:null},'real_window_forbidden');
  assert(manifest.collectionAllowed===false&&manifest.forecastAllowed===false&&manifest.deployable===false,'draft_only_forbidden_flags');
  assert.equal(manifest.sourceCommit,sourceCommit,'source_revision_mismatch');
  assert.equal(manifest.model,model,'candidate_mismatch');
  assert.equal(manifest.runtimeExecutable,false,'runtime_not_bundled');
}

function summarizeInputs(files){
  const json=name=>JSON.parse(files.get(name));
  const history=JSON.parse(gunzipSync(files.get('history.json.gz'),{maxOutputLength:16*1024*1024}));
  const h=summarizeHistory(history,1418,r2Sha);
  const c=json('calendar.json'),s=json('window-screen.json'),x=json('shared-exclusions.json');
  assert.equal(s.status,'draft_no_eligible_slot','screen_status_mismatch');
  assert.equal(s.registeredAt,null,'screen_already_registered');
  assert.equal(s.candidateMaps,h.maps,'screen_map_count_mismatch');
  assert.equal(s.historyCutoff,h.evidenceCutoff,'screen_history_cutoff_mismatch');
  assert.deepEqual(s.inputs,{calendar:calendarSha,prior:priorSha,shared:sharedSha,history:historySha,
    eplR2:eplSha,dlR2:dlSha,localReview:localReviewSha},'screen_input_mismatch');
  assert.equal(s.checkedAt,c.observedAt,'calendar_receipt_mismatch');
  assert.equal(s.until,c.until,'calendar_range_mismatch');
  assert(c.complete===true&&utc(s.checkedAt)>utc(h.evidenceCutoff)&&utc(c.until)>utc(c.observedAt),'incomplete_calendar_snapshot');
  assert.equal(s.verdicts.length,c.fixtures.length,'missing_slot_verdict');
  assert(s.verdicts.every(v=>v.status==='blocked')&&s.counts.eligible===0,'eligible_slot_requires_separate_review');
  assert.equal(x.revisions.length,s.exclusionScope.registryRevisions,'registry_revision_count_mismatch');
  assert.equal(s.exclusionScope.globalComplete,false,'global_independence_not_certified');
  const reservations=new Set([...json('epl-r2-cohort.json').slots.map(r=>r.fixtureId),...json('dl30-r2-policy.json').slots]);
  assert(s.verdicts.every(v=>v.reasons.includes('already_reserved')===reservations.has(v.fixtureId)),'r2_reservation_mismatch');
  return {history:h,calendar:{checkedAt:s.checkedAt,boundedUntil:s.until,eligibleSlots:0,reservedBO3:s.counts.reservedBO3},
    exposure:{registryRevisions:x.revisions.length,globalComplete:false},r2:{unchanged:true,sha256:r2Sha}};
}
function guardSpecs(files){
  for(const s of specs){
    const bytes=files.get(s.name);
    assert(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=16*1024*1024,'input_missing_or_too_large: '+s.name);
    if(s.expected) assert.equal(sha256(bytes),s.expected,'pinned_input_mismatch: '+s.name);
  }
}
async function readFileOnly(path) {
  const stat=await lstat(path);
  assert(stat.isFile()&&stat.size<=16*1024*1024,'regular_bundle_file_required');
  return readFile(path);
}
export async function verifyBundle(directory,expectedSha) {
  assert(isSha(expectedSha),'external_manifest_sha_required');
  const bytes=await readFileOnly(join(directory,manifestName));
  assert.equal(sha256(bytes),expectedSha,'manifest_sha_mismatch');
  const manifest=JSON.parse(bytes);
  assertDraft(manifest);
  assert.equal(manifest.files?.length,specs.length,'unexpected_file_inventory');
  const files=new Map();
  for (const s of specs) {
    const row=manifest.files.find(f=>f.name===s.name);
    assert(row&&row.origin===s.path&&row.kind===s.kind&&isSha(row.sha256),'unexpected_bundle_file');
    const data=await readFileOnly(join(directory,s.name));
    assert(data.length===row.bytes&&sha256(data)===row.sha256,'bundle_file_changed: '+s.name);
    files.set(s.name,data);
  }
  guardSpecs(files);
  assert.deepEqual(summarizeInputs(files),manifest.summary,'bundle_summary_mismatch');
  return {manifestSha256:expectedSha,status:manifest.status,files:manifest.files.length,
    history:manifest.summary.history,eligibleSlots:manifest.slots.length,registered:false,
    checkoutScoreMatchesReference:manifest.checkoutScoreMatchesReference};
}
async function create(root){
  const files=new Map(await Promise.all(specs.map(async s=>{
    const bytes=s.kind==='git'
      ? (await run('git',['show',sourceCommit+':'+s.path],{cwd:root,encoding:'buffer',windowsHide:true,maxBuffer:16*1024*1024})).stdout
      : await readFileOnly(join(root,s.path));
    return [s.name,bytes];
  })));
  guardSpecs(files);
  const summary=summarizeInputs(files);
  const checkoutScoreMatchesReference=sha256(await readFileOnly(join(root,'tools/research/bo3-canonical-elo-development.mjs')))===
    sha256(files.get('score-entry.mjs'));
  const manifest={format,status:'draft_no_eligible_slot',operator:'PC 2',registeredAt:null,slots:[],
    window:{stageIds:[],from:null,until:null,assessmentAt:null},collectionAllowed:false,forecastAllowed:false,
    deployable:false,sourceCommit,model,environmentObserved:{node:process.version,v8:process.versions.v8,
      platform:process.platform,arch:process.arch},runtimeExecutable:false,checkoutScoreMatchesReference,summary,
    files:specs.map(s=>({name:s.name,kind:s.kind,origin:s.path,sha256:sha256(files.get(s.name)),bytes:files.get(s.name).length}))};
  assertDraft(manifest);
  const bytes=Buffer.from(JSON.stringify(manifest,null,2)+'\n');
  const sha=sha256(bytes);
  const dir=resolve(root,parent,'bo3-1418-prereg-'+sha);
  const existing=await lstat(dir).catch(e=>{if(e.code!=='ENOENT') throw e;return null;});
  if(existing){
    assert(existing.isDirectory(),'bundle_directory_required');
    return {directory:dir,...await verifyBundle(dir,sha)};
  }
  const temp=await mkdtemp(resolve(root,parent,'bo3-1418-prereg-temp-'));
  for(const [name,data] of files) await writeFile(join(temp,name),data,{flag:'wx'});
  await writeFile(join(temp,manifestName),bytes,{flag:'wx'});
  await verifyBundle(temp,sha);
  await rename(temp,dir);
  return {directory:dir,...await verifyBundle(dir,sha)};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const [action,directory,sha,...extra]=process.argv.slice(2);
  assert(!extra.length&&((action==='prepare'&&!directory&&!sha)||(action==='verify'&&directory&&sha)),
    'usage: bo3-1418-preregistration.mjs prepare | verify DIRECTORY MANIFEST_SHA256');
  const result=action==='prepare'?await create(process.cwd()):await verifyBundle(resolve(directory),sha);
  console.log(JSON.stringify(result));
}
