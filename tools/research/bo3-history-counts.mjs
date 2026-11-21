import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { pagesFor } from './bo3-history-volume.mjs';

const prefix = 'docs/evidence/s3-09-';
const reportPath = prefix+'bo3-history-counts.json';
const cache = '.tools/bo3-history-counts';
const endpoint = 'https://api.opendota.com/api/explorer';
const planHash = '57e18013c2ae0e4214302b61fe97ea1c5632758704183509421cb99de14c768c';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function pinned(path, hash) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes),hash,path);
  return JSON.parse(bytes);
}
async function save(path, data) {
  const temp = path+'.'+randomUUID()+'.tmp';
  await writeFile(temp,data,{flag:'wx',flush:true});
  try { await link(temp,path); } finally { await unlink(temp); }
}
const isId = value => typeof value==='string' && /^[1-9]\d*$/.test(value);

// A difference list keeps the Explorer GET short even with all reserved map IDs.
export function differences(ids) {
  const sorted = [...ids].map(id=>{ assert(isId(id)); return BigInt(id); }).sort((a,b)=>a<b?-1:a>b?1:0);
  assert(sorted.length && new Set(sorted).size===sorted.length);
  return sorted.map((n,i)=>String(n-(sorted[i-1]??0n))).join(' ');
}
export function countSql(intervals, start, exclusions) {
  assert(Number.isSafeInteger(start) && start>0 && intervals.length>=1 && intervals.length<=5);
  const bounds = intervals.map(({account,lo,hi})=>{
    assert(isId(account) && Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && lo>start && hi>lo);
    return '('+account+'::bigint,'+lo+','+hi+')';
  }).join(',');
  assert(exclusions.editions.length && exclusions.editions.every(isId));
  const list = ids => "SELECT sum(d) OVER (ORDER BY pos)::bigint FROM unnest(string_to_array('"+
    differences(ids)+"',' ')::bigint[]) WITH ORDINALITY AS t(d,pos)";
  return `SELECT count(DISTINCT m.match_id)::int AS maps FROM (VALUES ${bounds}) a(account,lo,hi)
JOIN player_matches p ON p.account_id=a.account JOIN matches m ON m.match_id=p.match_id
JOIN leagues l ON l.leagueid=m.leagueid WHERE l.tier IN ('professional','premium')
AND m.match_id>0 AND m.lobby_type=1 AND m.duration>0 AND m.radiant_win IS NOT NULL
AND m.start_time>=${start} AND m.start_time+m.duration>=a.lo AND m.start_time+m.duration<a.hi
AND m.leagueid NOT IN (${exclusions.editions.join(',')}) AND coalesce(m.series_id,0) NOT IN (${list(exclusions.series)})
AND m.match_id NOT IN (${list(exclusions.maps)})`;
}
export function countFrom(content) {
  const body = JSON.parse(content);
  assert.equal(body.err,null);
  assert.equal(body.command,'SELECT');
  assert.equal(body.rowCount,1);
  assert(Array.isArray(body.rows) && body.rows.length===1);
  assert.deepEqual(Object.keys(body.rows[0]),['maps']);
  const count = body.rows[0].maps;
  assert(Number.isSafeInteger(count) && count>=0);
  return count;
}
async function readCached(path) {
  try { return JSON.parse(await readFile(path)); }
  catch(e) { if(e.code!=='ENOENT') throw e; return null; }
}
async function capture(query) {
  const querySha256 = sha(query), path = cache+'/'+querySha256+'.json';
  const existing = await readCached(path);
  if(existing) return existing;
  const url = new URL(endpoint);
  url.searchParams.set('sql',query);
  for(let attempt=0;attempt<3;attempt++) {
    await delay(1200);
    const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(60000)});
    if((response.status===429 || response.status>=500) && attempt<2) {
      const retry = response.headers.get('retry-after');
      await response.body.cancel();
      const ms = retry===null ? 2000*(attempt+1) : /^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-Date.now();
      assert(Number.isFinite(ms) && ms<=60000,'provider requested a later retry: '+retry);
      await delay(Math.max(ms,0));
      continue;
    }
    assert.equal(response.status,200,'OpenDota HTTP '+response.status);
    const bytes = Buffer.from(await response.arrayBuffer()), content = bytes.toString('utf8');
    assert.equal(sha(bytes),sha(content));
    countFrom(content);
    const receipt = {querySha256,fetchedAt:new Date().toISOString(),payloadSha256:sha(bytes),content};
    await save(path,JSON.stringify(receipt));
    return receipt;
  }
}
async function run(mode) {
  assert(['capture','verify'].includes(mode));
  const plan = await pinned(prefix+'bo3-history-volume.json',planHash);
  const policyPath='tools/research/bo3-history-volume-policy.json';
  const policy=await pinned(policyPath,plan.hashes[policyPath]);
  const uniformPath=prefix+'bo3-uniform-history.json';
  const uniform=await pinned(uniformPath,plan.hashes[uniformPath]);
  const series=new Set(),maps=new Set(),editions=new Set();
  for(const scope of ['wallachia','four-edition']) {
    const path=prefix+scope+'-bo3-registration.json';
    const reg=await pinned(path,uniform.sources[path]);
    reg.window.editionIds.forEach(id=>editions.add(id));
    for(const r of reg.rows) { series.add(r.seriesId); r.mapIds.forEach(id=>maps.add(id)); }
  }
  assert.deepEqual(new Set(plan.reservedEditions),editions);
  assert.equal(plan.batches.length,39);
  const saved=await readCached(reportPath);
  if(mode==='verify') assert(saved,'count report missing');
  if(mode==='capture' && !saved) await mkdir(cache,{recursive:true});
  const rows=[];
  for(const [i,b] of plan.batches.entries()) {
    const query=countSql(b.intervals,plan.fromStartInclusive,{series,maps,editions:plan.reservedEditions});
    const receipt=saved ? saved.rows[i].receipt : await capture(query);
    assert.equal(receipt.querySha256,sha(query));
    assert.equal(receipt.payloadSha256,sha(receipt.content));
    assert.equal(new Date(receipt.fetchedAt).toISOString(),receipt.fetchedAt);
    const count=countFrom(receipt.content);
    assert(count>=b.knownIndexedMaps,'provider count below archived minimum in batch '+(i+1));
    rows.push({batch:i+1,count,pages:pagesFor(count,policy.distinctMapsPerPage),receipt});
    if(!saved) console.log('batch',i+1,'of',plan.batches.length,'maps',count);
  }
  const report={format:'bo3-history-counts-v1',planSha256:planHash,codeSha256:sha(await readFile(new URL(import.meta.url))),
    endpoint,pageSize:policy.distinctMapsPerPage,batches:rows.length,
    sumWithinBatches:rows.reduce((s,r)=>s+r.count,0),enumerationPages:rows.reduce((s,r)=>s+r.pages,0),
    globalUniqueMaps:null,rows};
  if(saved) assert.deepEqual(report,saved);
  else await save(reportPath,JSON.stringify(report,null,2)+'\n');
  console.log(mode,report.batches,report.sumWithinBatches,report.enumerationPages);
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await run(process.argv[2]);
