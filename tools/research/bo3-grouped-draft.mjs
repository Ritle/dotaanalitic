import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {sha,pinned} from './research-inputs.mjs';
import {scoreAccountGroupCandidate} from './score-bo3-account-group-candidate.mjs';
import {verifyBundle} from './bo3-1418-preregistration.mjs';
import {buildAuditedAccountManifest} from './prepare-bo3-1418-account-manifest.mjs';

const root=new URL('../../',import.meta.url);
const dir='.tools/epl-monitor-preparation/';
const prefix='bo3-grouped-account-draft-';
const format='bo3-grouped-account-window-draft-v1';
const usage='future-window-preparation';
const model='player-history-weighted-elo-bo3-v1';
const historySha='90dc15da34a95ed57618ceedc598d942243a94f7f02f3f96df7e3da73eff2046';
const groupSha='50bb618f0f716763ccd6c3e148431594a02e09fcad220b68cc5cbcb1cd3adc95';
const auditSha='36231c66f270e295cb102f5a6d121dc9fc76e2fdab662530ae71d6b61278daf1';
const referenceSha='71e62d8c080caa043abe2c87f0e9c423d337ce222c0920dbd4615b2f0f693b66';
const r2Sha='bafee7d5ad05a0d2a0d1a1eefd98820abd101f350627cadd0210deb8253fcdc1';
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const encode=value=>JSON.stringify(value,null,2)+'\n';
const rootFile=name=>fileURLToPath(new URL(name,root));

function draftOnly(draft){
  assert.equal(draft.format,format,'invalid grouped draft format');
  assert.equal(draft.status,'draft_not_registered','grouped window must be a draft');
  assert.equal(draft.model,model,'grouped candidate mismatch');
  assert(draft.syntheticOnly===true||draft.syntheticOnly===false,'draft must identify synthetic inputs');
  assert.equal(draft.registeredAt,null,'real registration forbidden in draft');
  assert.deepEqual(draft.slots,[],'real slots forbidden in draft');
  assert(draft.deployable===false&&draft.collectionAllowed===false&&draft.forecastAllowed===false,'draft cannot authorize capture');
  for(const name of ['historySha256','accountGroupManifestSha256']) assert(digest(draft[name]),'invalid draft digest');
  assert(Number.isSafeInteger(draft.historyMaps)&&draft.historyMaps>0,'invalid draft history count');
}
export async function inspectGroupedDraft(draft,baseDir=dir){
  draftOnly(draft);
  const bytes=await readFile(resolve(baseDir,'bo3-account-groups-'+draft.accountGroupManifestSha256+'.json'));
  assert.equal(sha(bytes),draft.accountGroupManifestSha256,'account group manifest digest mismatch');
  const group=JSON.parse(bytes);
  assert.equal(group.format,'bo3-confirmed-account-groups-v1','account group manifest format mismatch');
  assert.equal(group.usage,usage,'account group manifest usage mismatch');
  assert.equal(group.status,'audited_draft_not_registered','expected audited group draft');
  assert.equal(group.registeredAt,null,'account group already registered');
  assert.deepEqual(group.slots,[],'account group real slots forbidden');
  assert.equal(group.deployable,false,'account group deployment forbidden');
  assert.equal(group.historySha256,draft.historySha256,'account group belongs to another history');
  assert.equal(group.historyMaps,draft.historyMaps,'account group map count mismatch');
  if(draft.syntheticOnly) assert.equal(group.syntheticOnly,true,'synthetic group manifest required');
  else assert.notEqual(group.syntheticOnly,true,'synthetic group cannot attach to real draft');
  const snapshot=await readFile(resolve(baseDir,'epl-bo3-history-candidate-'+draft.historySha256+'.json.gz'));
  assert.equal(sha(snapshot),draft.historySha256,'history bytes differ from draft');
  const history=JSON.parse(gunzipSync(snapshot,{maxOutputLength:16*1024*1024}));
  assert.equal(history.usage,usage,'snapshot usage mismatch');
  assert.equal(history.maps?.length,draft.historyMaps,'snapshot map count mismatch');
  assert.equal(history.evidenceCutoff,group.historyCutoff,'snapshot cutoff mismatch');
  if(draft.syntheticOnly) assert.equal(history.syntheticOnly,true,'synthetic history required');
  else assert.notEqual(history.syntheticOnly,true,'synthetic history cannot attach to real draft');
  return {group,history};
}

// Test-only entry. Real drafts are verified by the CLI without any scoring.
export async function scoreSyntheticGroupedDraft(draft,target){
  draftOnly(draft);
  assert(draft.syntheticOnly&&target?.syntheticOnly===true&&target.provider==='synthetic','synthetic draft and target required');
  await inspectGroupedDraft(draft);
  return scoreAccountGroupCandidate(draft.accountGroupManifestSha256,target);
}

async function makeExpected(){
  const refDir=rootFile(dir+'bo3-1418-prereg-'+referenceSha);
  const ref=await verifyBundle(refDir,referenceSha);
  assert.equal(ref.history.maps,1418);
  assert.equal(ref.eligibleSlots,0);
  assert.equal(ref.registered,false);
  const audit=await pinned(rootFile(dir+'bo3-1418-confirmed-account-audit-'+auditSha+'.json'),auditSha);
  const history=await readFile(rootFile(dir+'epl-bo3-history-candidate-'+historySha+'.json.gz'));
  const manifest=buildAuditedAccountManifest(history,audit,{expectedHistorySha:historySha,expectedAuditSha:auditSha,
    expectedPairs:[['917164766','876690044']],expectedMaps:1418});
  assert.equal(sha(encode(manifest)),groupSha,'audited group no longer reproduces pinned bytes');
  assert.equal(sha(await readFile(rootFile('.tools/dl30-playoff-history-r2.gz'))),r2Sha,'R2 digest mismatch');
  const reference=await pinned(resolve(refDir,'manifest.json'),referenceSha);
  const entry=reference.files.find(f=>f.name==='score-entry.mjs');
  assert(entry&&digest(entry.sha256),'missing reference score digest');
  const codePaths=['tools/research/bo3-account-groups.mjs','tools/research/score-bo3-account-group-candidate.mjs'];
  const groupedCode=Object.fromEntries(await Promise.all(codePaths.map(async path=>[path,sha(await readFile(rootFile(path)))])));
  const draft={format,status:'draft_not_registered',operator:'PC 2',model,syntheticOnly:false,deployable:false,
    collectionAllowed:false,forecastAllowed:false,registeredAt:null,slots:[],historySha256:historySha,historyMaps:1418,
    accountGroupManifestSha256:groupSha,referenceDraftSha256:referenceSha,referenceScoreSha256:entry.sha256,
    r2HistorySha256:r2Sha,groupedCode,groups:manifest.links.length,groupMaps:manifest.coverage.map(x=>x.uniqueMaps)};
  await inspectGroupedDraft(draft,rootFile(dir));
  return draft;
}

async function cli(){
  const [action,draftSha,...extra]=process.argv.slice(2);
  assert(!extra.length&&((action==='prepare'&&!draftSha)||(action==='verify'&&digest(draftSha))),
    'usage: bo3-grouped-draft.mjs prepare | verify SHA256');
  const expected=await makeExpected(), text=encode(expected), found=sha(text);
  if(action==='verify') assert.equal(draftSha,found,'draft differs from pinned inputs');
  const path=rootFile(dir+prefix+found+'.json');
  if(action==='prepare'){
    try{await writeFile(path,text,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}
  }
  const bytes=await readFile(path);
  assert.equal(sha(bytes),found,'grouped draft digest mismatch');
  assert.equal(bytes.toString('utf8'),text,'stored grouped draft differs');
  console.log(JSON.stringify({path,sha256:found,status:expected.status,historyMaps:expected.historyMaps,
    groups:expected.groups,groupMaps:expected.groupMaps,accountGroupManifestSha256:groupSha,registered:false,slots:0}));
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await cli();
