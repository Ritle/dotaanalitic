import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {decodeHistory,historyRevision,readRegistryBlob} from './dl30-shared-history.mjs';
import {attachHistory,readScheduleInputs} from './prepare-dl30-upcoming-bo3.mjs';
import {readSnapshot} from './bo5-first-map-timing.mjs';
import {evidenceMicros} from './bo3-rolling-core.mjs';

const [mode,target,source,...rest]=process.argv.slice(2);
assert(!rest.length && (!source || source==='--operational-copy') && target &&
  (mode==='--directory' || (mode==='--bundle' && /^[a-f0-9]{64}$/.test(target))),
  'Usage: verify-dl30-shared-inputs (--directory DIRECTORY | --bundle SHA256) [--operational-copy]');
const url=process.env.RESEARCH_DATABASE_URL;
assert(url,'RESEARCH_DATABASE_URL required');
const operationsUrl=new URL(url);
operationsUrl.pathname='/dota_operations_stage';
const revision=historyRevision;
const history=decodeHistory(await readRegistryBlob(url,revision.artifactSha256,revision.compressedBytes));
const pattern=/^[1-9]\d*-[1-9]\d*-[1-9]\d*\.json$/;
const rows=[];
async function verify(name,bytes) {
  const {input,format,mode:origin,preparedAt,preparedBeforeScheduledStart}=JSON.parse(bytes);
  assert(format==='dl30-first-pair-input-v1' && origin==='automatic' && input.forecastIssued===false);
  assert(evidenceMicros(input.page.cutoff)<=evidenceMicros(preparedAt));
  assert.equal(preparedBeforeScheduledStart,evidenceMicros(preparedAt)<evidenceMicros(input.meeting.scheduledAt));
  assert(input.meeting.tournament.providerTournamentId==='22545' && input.meeting.eventSeries.providerEventSeriesId==='11243');
  const ids=input.meeting.opponents.map(t=>t.providerTeamId).sort((a,b)=>a.length-b.length || a.localeCompare(b));
  assert.equal(name,[input.meeting.providerMatchId,...ids].join('-')+'.json');
  assert(input.feature && input.sides?.length===2 && !rows.some(r=>r.name===name),'missing feature inputs or duplicate receipt');
  let actual=input;
  if (source) {
    actual=await readSnapshot(operationsUrl.href,db=>readScheduleInputs(db,input.page.id,input.meeting.providerMatchId));
    assert.deepEqual(actual.page,input.page);
    assert.deepEqual(actual.meeting,input.meeting);
    assert.deepEqual(actual.sides,input.sides);
  }
  const replay=await attachHistory(actual,async()=>history);
  assert.deepEqual(replay.feature,input.feature);
  assert.equal(replay.status,input.status);
  assert.equal(replay.historyFrozenAt,input.historyFrozenAt);
  assert.equal(replay.candidate,input.candidate);
  rows.push({name,status:replay.status,preparedBeforeScheduledStart,fingerprint:replay.feature.fingerprint});
}
if (mode==='--bundle') {
  const bundle=JSON.parse(await readRegistryBlob(url,target,1024*1024));
  assert(bundle.format==='shared-research-bundle-v1' && Array.isArray(bundle.files) && bundle.files.length<=1000);
  for (const f of bundle.files) {
    const name=basename(f.path);
    assert(pattern.test(name) && f.path==='.tools/dl30-first-pairs/'+name && f.kind==='direct' && f.sha256===f.storedSha256);
    await verify(name,await readRegistryBlob(url,f.sha256,1024*1024));
  }
} else {
  for (const name of (await readdir(target)).filter(n=>pattern.test(n)).sort()) await verify(name,await readFile(join(target,name)));
}
assert(rows.length>0,'empty batch');
console.log(JSON.stringify({inputSource:source?'operational_database':'saved_receipts',verified:rows.length,ready:rows.filter(r=>r.status==='ready').length,
  beforeStart:rows.filter(r=>r.preparedBeforeScheduledStart).length,
  historySha256:revision.artifactSha256,rows}));
