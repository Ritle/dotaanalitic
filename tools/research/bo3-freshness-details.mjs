import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createProviderRuntime, parseSource } from '../../packages/ingestion/dist/index.js';
import { cached, sha } from './wallachia-prior-replay-inputs.mjs';
import { detailReasons, pinned, queuePath, saveOnce } from './bo3-history-queue-details.mjs';

export const prefix='docs/evidence/s3-09-bo3-';
export const freshnessHash='02367cd1a1d1f1c132847262d302832ea8f22656c32f1921d4d9526c19cb07e4';
const dir='.tools/bo3-freshness-full';
async function fetched(id,runtime) {
  const file=dir+'/'+id+'.json.gz';
  try {return JSON.parse(gunzipSync(await readFile(file)));}
  catch(e){if(e.code!=='ENOENT'||!runtime) throw e;}
  for(let attempt=0;;attempt++) {
    try {
      const obs=await runtime.client.getMatchSource(id);
      assert.equal(sha(obs.rawBody),obs.source.payloadSha256);assert.equal(String(obs.data.match_id),id);
      await saveOnce(file,gzipSync(JSON.stringify(obs)));
      return obs;
    } catch(e) {
      if(attempt>=2 || e.code!=='source_rate_limited' || !(e.retryAfterMs>0 && e.retryAfterMs<=60000)) throw e;
      await delay(e.retryAfterMs+100);
    }
  }
}
export async function freshnessDetails(online=false) {
  const plan=await pinned(prefix+'queue-freshness.json',freshnessHash);
  const queue=await pinned(queuePath,plan.queueHash),path=prefix+'history-pages.json';
  const pages=await pinned(path,queue.sources[path]);
  const recent=await pinned(prefix+'history-pages-source.json.gz',pages.sourceSha256);
  const archive=await pinned(prefix+'gap-source.json.gz',pages.gapSourceSha256);
  const volume=await pinned(prefix+'history-volume.json',plan.volumeHash);
  const {cacheIds,fetchIds}=plan.totals,ids=[...cacheIds,...fetchIds],wanted=new Set(ids),metadata=new Map();
  assert.equal(wanted.size,ids.length);
  for(const page of [...recent,...archive.pages]) {
    assert.equal(sha(page.content),page.payloadSha256);
    for(const m of JSON.parse(page.content).rows) if(wanted.has(m.match_id)) {
      if(metadata.has(m.match_id)) assert.deepEqual(metadata.get(m.match_id),m);
      metadata.set(m.match_id,m);
    }
  }
  assert.equal(metadata.size,wanted.size);
  if(online) await mkdir(dir,{recursive:true});
  const runtime=online?createProviderRuntime(process.env,3*fetchIds.length):null;
  const observations=new Map(),details=[];
  try {
    for(const id of ids) {
      const fromCache=cacheIds.includes(id),obs=fromCache?await cached(id):await fetched(id,runtime);
      const hash=sha(obs.rawBody),meta=metadata.get(id);
      assert.equal(hash,obs.source.payloadSha256);assert.equal(obs.source.endpoint,'/matches/'+id);
      if(fromCache) assert.equal(hash,volume.cacheHashes[id]);
      const {match,issues}=parseSource(obs,id),reasons=match?detailReasons(match,meta,obs.source.fetchedAt):issues;
      details.push({id,source:fromCache?'cache':'fetch',payloadSha256:hash,fetchedAt:obs.source.fetchedAt,
        seriesId:meta.series_id,reasons,winningTeamId:!reasons.length?(match.radiant_win?match.radiant_team_id:match.dire_team_id)??null:null});
      if(!reasons.length) observations.set(id,obs);
      if(online && details.length%10===0) console.log('checked',details.length,'of',ids.length);
    }
  } finally {await runtime?.close();}
  return {plan,details,observations,metadata};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode=process.argv[2];assert(['capture','verify'].includes(mode));
  const r=await freshnessDetails(mode==='capture');
  console.log('checked',r.details.length,'eligible detail responses',r.observations.size,r.details.filter(x=>x.reasons.length));
}
