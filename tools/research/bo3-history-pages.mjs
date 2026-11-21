import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { countSql } from './bo3-history-counts.mjs';
import { verifiedSlots } from './bo3-summer-screen.mjs';
import { readSource, study } from './bo3-gap-source.mjs';

const base='docs/evidence/s3-09-bo3-history-';
const countsHash='c52c405c2ba5dc52f443e18647ec898cc2c4aa77045c779dab82c5b9fdbb6faa';
const dir='.tools/bo3-history-pages';
const packPath=base+'pages-source.json.gz', reportPath=base+'pages.json';
const digest=b=>createHash('sha256').update(b).digest('hex');
const id=s=>typeof s==='string' && /^[1-9]\d*$/.test(s);
async function pinned(path,hash) {
  const b=await readFile(path);
  assert.equal(digest(b),hash,path);
  return JSON.parse(b);
}
async function optional(path) {
  try {return await readFile(path);} catch(e){if(e.code!=='ENOENT') throw e; return null;}
}
async function save(path,bytes) {
  const tmp=path+'.'+randomUUID()+'.tmp';
  await writeFile(tmp,bytes,{flag:'wx',flush:true});
  try {await link(tmp,path);} finally {await unlink(tmp);}
}
export function pageSql(count,cursor,size) {
  const head='SELECT count(DISTINCT m.match_id)::int AS maps ';
  assert(count.startsWith(head) && (cursor==='0'||id(cursor)) && Number.isSafeInteger(size) && size>0 && size<=250);
  return `WITH page AS (SELECT DISTINCT m.match_id ${count.slice(head.length)} AND m.match_id>${cursor}
ORDER BY m.match_id LIMIT ${size})
SELECT m.match_id::text,m.series_id::text,m.leagueid::text,l.tier,m.lobby_type,m.start_time,m.duration,
json_agg(json_build_array(p.player_slot,p.account_id::text) ORDER BY p.player_slot) AS slots
FROM page JOIN matches m ON page.match_id=m.match_id JOIN leagues l ON l.leagueid=m.leagueid
JOIN player_matches p ON p.match_id=m.match_id
GROUP BY m.match_id,m.series_id,m.leagueid,l.tier,m.lobby_type,m.start_time,m.duration ORDER BY m.match_id`;
}
export function pageRows(content,{cursor,size,start,intervals,held}) {
  const b=JSON.parse(content);
  assert(b.command==='SELECT' && b.err===null && Array.isArray(b.rows) && b.rows.length===b.rowCount && b.rowCount<=size);
  for(const m of b.rows) {
    assert.deepEqual(Object.keys(m).sort(),['duration','leagueid','lobby_type','match_id','series_id','slots','start_time','tier']);
    assert(id(m.match_id) && BigInt(m.match_id)>BigInt(cursor) && id(m.leagueid));
    assert(!held.maps.has(m.match_id) && !held.series.has(m.series_id) && !held.editions.includes(m.leagueid));
    assert(m.series_id===null || m.series_id==='0' || id(m.series_id));
    assert(['professional','premium'].includes(m.tier) && m.lobby_type===1 && Number.isSafeInteger(m.duration) && m.duration>0);
    assert(Number.isSafeInteger(m.start_time) && m.start_time>=start);
    const end=m.start_time+m.duration;
    assert(Array.isArray(m.slots) && m.slots.every(p=>Array.isArray(p) && p.length===2));
    assert(intervals.some(i=>end>=i.lo && end<i.hi && m.slots.some(p=>p[1]===i.account)));
    cursor=m.match_id;
  }
  return b.rows;
}
async function fetchPage(query) {
  const url=new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql',query);
  for(let attempt=1;attempt<=3;attempt++) {
    await delay(1200);
    const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(60000)});
    if((res.status===429||res.status>=500) && attempt<3) {
      const retry=res.headers.get('retry-after');
      await res.body.cancel();
      const ms=retry===null?2000*attempt:/^\d+$/.test(retry)?Number(retry)*1000:Date.parse(retry)-Date.now();
      assert(Number.isFinite(ms) && ms<=60000,'provider requested later retry: '+retry);
      await delay(Math.max(0,ms));
      continue;
    }
    assert.equal(res.status,200,'OpenDota HTTP '+res.status);
    const raw=Buffer.from(await res.arrayBuffer()),content=raw.toString('utf8');
    assert.equal(digest(content),digest(raw));
    return {querySha256:digest(query),payloadSha256:digest(raw),fetchedAt:new Date().toISOString(),content};
  }
}
async function run(mode) {
  assert(['capture','verify'].includes(mode));
  const counts=await pinned(base+'counts.json',countsHash);
  const plan=await pinned(base+'volume.json',counts.planSha256);
  const uniformPath='docs/evidence/s3-09-bo3-uniform-history.json';
  const uniform=await pinned(uniformPath,plan.hashes[uniformPath]);
  const held={maps:new Set(),series:new Set(),editions:plan.reservedEditions};
  for(const scope of ['wallachia','four-edition']) {
    const path='docs/evidence/s3-09-'+scope+'-bo3-registration.json';
    const reg=await pinned(path,uniform.sources[path]);
    for(const r of reg.rows) {held.series.add(r.seriesId); for(const m of r.mapIds) held.maps.add(m);}
  }
  const packed=await optional(packPath);
  if(mode==='verify') assert(packed,'missing page archive');
  const archived=packed?JSON.parse(gunzipSync(packed)):null;
  if(!packed) await mkdir(dir,{recursive:true});
  const receipts=[],batches=[],maps=new Map();
  for(const [index,b] of plan.batches.entries()) {
    const sql=countSql(b.intervals,plan.fromStartInclusive,held);
    const baseline=counts.rows[index];
    assert.equal(digest(sql),baseline.receipt.querySha256);
    let cursor='0',n=0,pages=0;
    for(;;) {
      assert(pages<=baseline.pages+3,'page budget exceeded in batch '+(index+1));
      const query=pageSql(sql,cursor,counts.pageSize),hash=digest(query),file=dir+'/'+hash+'.json.gz';
      const cached=archived ? null : await optional(file);
      const receipt=archived ? archived[receipts.length] : cached ? JSON.parse(gunzipSync(cached)) : await fetchPage(query);
      assert.equal(receipt.querySha256,hash);
      assert.equal(receipt.payloadSha256,digest(receipt.content));
      assert.equal(new Date(receipt.fetchedAt).toISOString(),receipt.fetchedAt);
      const rows=pageRows(receipt.content,{cursor,size:counts.pageSize,start:plan.fromStartInclusive,intervals:b.intervals,held});
      if(!archived && !cached) await save(file,gzipSync(JSON.stringify(receipt)));
      for(const m of rows) {
        const prev=maps.get(m.match_id);
        if(prev) assert.deepEqual(m,prev,'conflicting page observations '+m.match_id);
        maps.set(m.match_id,m);
      }
      n+=rows.length; pages++; receipts.push(receipt);
      if(rows.length<counts.pageSize) break;
      cursor=rows.at(-1).match_id;
    }
    batches.push({batch:index+1,expected:baseline.count,observed:n,delta:n-baseline.count,pages});
    if(!archived) console.log('batch',index+1,'maps',n,'expected',baseline.count,'pages so far',receipts.length);
  }
  if(archived) assert.equal(archived.length,receipts.length);
  const bytes=packed??gzipSync(JSON.stringify(receipts));
  if(!packed) await save(packPath,bytes);
  const listed=new Set(maps.keys());
  const old=await readSource(await study());
  assert.equal(old.sourceSha256,plan.gapSourceSha256);
  for(const r of plan.rows.filter(r=>r.indexed)) {
    const m=old.maps.get(r.id);
    assert(m && r.slotsVerified===verifiedSlots(m.slots));
    if(listed.has(r.id)) assert.deepEqual(m,maps.get(r.id),'archived metadata conflict '+r.id);
    else maps.set(r.id,m);
  }
  const inventory=await pinned('.tools/s309-wallachia-local-inventory-r1.json',plan.inventorySha256);
  const local=new Set(inventory.source.candidates.map(m=>m.matchId));
  const ids=[...maps.keys()].sort((a,b)=>Number(BigInt(a)-BigInt(b)));
  const groups={local:[],cachedOnly:[],missingCompleteSlots:[],missingIncompleteSlots:[]};
  for(const id of ids) {
    const key=local.has(id)?'local':Object.hasOwn(plan.cacheHashes,id)?'cachedOnly':
      verifiedSlots(maps.get(id).slots)?'missingCompleteSlots':'missingIncompleteSlots';
    groups[key].push(id);
  }
  const total=batches.reduce((s,b)=>s+b.observed,0);
  const report={format:'bo3-history-pages-v1',codeSha256:digest(await readFile(new URL(import.meta.url))),
    countsSha256:countsHash,sourceSha256:digest(bytes),gapSourceSha256:old.sourceSha256,inventorySha256:plan.inventorySha256,
    batches,pages:receipts.length,totalWithinBatches:total,listedUnique:listed.size,repeatedAcrossBatches:total-listed.size,
    archivedOnly:maps.size-listed.size,combinedUnique:maps.size,previousCandidatesUnconfirmed:plan.rows.filter(r=>!maps.has(r.id)).map(r=>r.id),
    groups,targetOutcomesScored:false,fullDetailsDownloaded:0};
  const existing=await optional(reportPath);
  if(existing) assert.deepEqual(report,JSON.parse(existing)); else {assert(mode==='capture');await save(reportPath,JSON.stringify(report,null,2)+'\n');}
  console.log(mode,receipts.length,listed.size,maps.size,Object.fromEntries(Object.entries(groups).map(([k,v])=>[k,v.length])));
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await run(process.argv[2]);
