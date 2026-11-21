import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { createProviderRuntime, completedObservation, parseSource } from '../../packages/ingestion/dist/index.js';
import { sha } from './bo3-gap-source.mjs';
import { cached } from './wallachia-prior-replay-inputs.mjs';
import { verifiedSlots } from './bo3-summer-screen.mjs';

export const queuePath='docs/evidence/s3-09-bo3-history-queue.json';
export const queueHash='3bf4bffd89b4a1c876b51facf40df6b45b675b63cbe1209c29755692675b4ef3';
const freshDir='.tools/bo3-queue-full';
export async function pinned(path,hash) {
  const bytes=await readFile(path);
  assert.equal(sha(bytes),hash,path);
  return JSON.parse(path.endsWith('.gz')?gunzipSync(bytes):bytes);
}
export async function saveOnce(path,bytes) {
  const tmp=path+'.'+randomUUID()+'.tmp';
  try {await writeFile(tmp,bytes,{flag:'wx',flush:true});await link(tmp,path);}
  finally {await unlink(tmp).catch(e=>{if(e.code!=='ENOENT') throw e;});}
}
async function newDetail(id,runtime) {
  const path=freshDir+'/'+id+'.json.gz';
  try {return JSON.parse(gunzipSync(await readFile(path)));}
  catch(e) {if(e.code!=='ENOENT'||!runtime) throw e;}
  let obs;
  try {obs=await runtime.client.getMatchSource(id);}
  catch(e) {
    if(e.code!=='source_rate_limited'||!(e.retryAfterMs>0 && e.retryAfterMs<=60000)) throw e;
    await delay(e.retryAfterMs+100);
    obs=await runtime.client.getMatchSource(id);
  }
  assert.equal(sha(obs.rawBody),obs.source.payloadSha256);
  assert.equal(String(obs.data.match_id),id);
  await saveOnce(path,gzipSync(JSON.stringify(obs)));
  return obs;
}
export function detailReasons(m,meta,fetchedAt) {
  const reasons=[];
  if(m.match_id!==meta.match_id || m.leagueid!==meta.leagueid || m.series_id!==meta.series_id ||
    m.lobby_type!==1 || !['professional','premium'].includes(meta.tier)) reasons.push('MAP_CONTEXT_MISMATCH');
  if(!completedObservation(m,fetchedAt) || typeof m.radiant_win!=='boolean' ||
    m.start_time!==meta.start_time || m.duration!==meta.duration) reasons.push('COMPLETION_MISMATCH');
  const slots=(m.players??[]).map(p=>[p.player_slot,p.account_id]).sort((a,b)=>a[0]-b[0]);
  if(!verifiedSlots(slots) || JSON.stringify(slots)!==JSON.stringify(meta.slots)) reasons.push('SLOTS_MISMATCH');
  return reasons;
}
export async function queueDetails(online=false) {
  const q=await pinned(queuePath,queueHash);
  const path='docs/evidence/s3-09-bo3-history-pages.json';
  const pages=await pinned(path,q.sources[path]);
  const plan=await pinned('docs/evidence/s3-09-bo3-history-volume.json','57e18013c2ae0e4214302b61fe97ea1c5632758704183509421cb99de14c768c');
  const recent=await pinned('docs/evidence/s3-09-bo3-history-pages-source.json.gz',pages.sourceSha256);
  const old=await pinned('docs/evidence/s3-09-bo3-gap-source.json.gz',pages.gapSourceSha256);
  const ids=[...q.queue.cachedIds,...q.queue.downloadIds],wanted=new Set(ids),metadata=new Map();
  assert.equal(wanted.size,131);
  for(const page of [...recent,...old.pages]) {
    assert.equal(sha(page.content),page.payloadSha256);
    for(const m of JSON.parse(page.content).rows) if(wanted.has(m.match_id)) {
      if(metadata.has(m.match_id)) assert.deepEqual(metadata.get(m.match_id),m);
      metadata.set(m.match_id,m);
    }
  }
  assert.equal(metadata.size,wanted.size);
  if(online) await mkdir(freshDir,{recursive:true});
  const runtime=online?createProviderRuntime(process.env,15):null;
  const observations=new Map(),details=[];
  try {
    for(const id of ids) {
      const fromCache=q.queue.cachedIds.includes(id),obs=fromCache?await cached(id):await newDetail(id,runtime);
      const hash=sha(obs.rawBody);
      assert.equal(hash,obs.source.payloadSha256);
      assert.equal(obs.source.endpoint,'/matches/'+id);
      if(fromCache) assert.equal(hash,plan.cacheHashes[id]);
      const {match,issues}=parseSource(obs,id),meta=metadata.get(id);
      const reasons=match?detailReasons(match,meta,obs.source.fetchedAt):issues;
      details.push({id,source:fromCache?'previous_cache':'new_detail',payloadSha256:hash,fetchedAt:obs.source.fetchedAt,
        seriesId:meta.series_id,reasons,winningTeamId:!reasons.length?(match.radiant_win?match.radiant_team_id:match.dire_team_id)??null:null});
      if(!reasons.length) observations.set(id,obs);
    }
  } finally {await runtime?.close();}
  return {q,observations,details,metadata};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  assert(['capture','check'].includes(process.argv[2]));
  const r=await queueDetails(process.argv[2]==='capture');
  console.log('details',r.details.length,'verified',r.observations.size,'issues',r.details.filter(m=>m.reasons.length));
}
