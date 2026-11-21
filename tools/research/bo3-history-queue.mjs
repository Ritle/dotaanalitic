import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createDatabase, readAccountEvidence, resolveIdentity, sql } from '../../packages/db/dist/index.js';
import { V1_FEATURE_POLICY } from '../../packages/prediction/dist/v1-features.js';
import { sha } from './bo3-gap-source.mjs';
import { verifiedSlots } from './bo3-summer-screen.mjs';

const prefix='docs/evidence/s3-09-';
const inventoryPath='.tools/s309-wallachia-local-inventory-r1.json';
const linksPath=prefix+'bo3-history-queue-identities.json';
const reportPath=prefix+'bo3-history-queue.json';
const policyPath='tools/research/bo3-history-queue-policy.json';
const sources={
  [policyPath]:'f8b2af417677ca511094d71e5f8a060cb3d375d18b2f32c788eb68afb6f4e627',
  [prefix+'bo3-history-pages.json']:'7b243f8c5ae53ab42940a55a56535f4289020098c68e0e468a869be4611fb360',
  [prefix+'bo3-uniform-history.json']:'314bf73b2af5323889cbf79d740854bb99787cf1921ee90cfaa051be5a5497b7',
  [linksPath]:'220f1e23405dc530d10dee16c668bf83a3c515e067f0e592ac40356ceacd83a7',
};
const minimum=V1_FEATURE_POLICY.minCompletedProMapsPerPlayer;
async function pinned(path, hash=sources[path]) {
  const bytes=await readFile(path);
  assert.equal(sha(bytes),hash,path);
  return JSON.parse(path.endsWith('.gz')?gunzipSync(bytes):bytes);
}
const byObservation=(a,b)=>a.observationId.localeCompare(b.observationId,'en');

// The inventory repository exports identity evidence only for accounts already present on local maps.
async function registrySupplement() {
  const uniform=await pinned(prefix+'bo3-uniform-history.json');
  const inv=await pinned(inventoryPath,uniform.sources[inventoryPath]);
  const uri=new URL(process.env.DATABASE_URL);
  assert(['localhost','127.0.0.1','[::1]'].includes(uri.hostname));
  const db=createDatabase(uri.toString());
  try {
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const revision=(await sql`SELECT revision::text FROM identity_registry_state WHERE singleton`.execute(tx)).rows[0].revision;
      assert.equal(revision,inv.source.identityRevision);
      const accounts=(await sql`SELECT external_account_id FROM player_account_evidence UNION SELECT external_account_id FROM player_external_accounts`.execute(tx)).rows;
      const all=(await readAccountEvidence(tx,accounts.map(r=>r.external_account_id)))
        .filter(r=>r.fetchedAt<=inv.source.request.snapshotAt);
      const present=new Set(inv.source.identities.map(r=>r.externalAccountId));
      assert.deepEqual(all.filter(r=>present.has(r.externalAccountId)).sort(byObservation),inv.source.identities.toSorted(byObservation));
      return {revision,snapshotAt:inv.source.request.snapshotAt,inventorySha256:uniform.sources[inventoryPath],
        extra:all.filter(r=>!present.has(r.externalAccountId)).sort(byObservation)};
    });
  } finally {await db.destroy();}
}

export function identityLookup(evidence, at) {
  const rows=evidence.filter(r=>r.fetchedAt<=at && (r.knownAt===null || r.knownAt<=at) && (r.eventAt===null || r.eventAt<=at));
  const byAccount=new Map(),reverse=new Map();
  for (const row of rows) {
    const group=byAccount.get(row.externalAccountId)??[];
    group.push(row); byAccount.set(row.externalAccountId,group);
    if(row.status==='verified') {
      const accounts=reverse.get(row.playerId)??new Set();
      accounts.add(row.externalAccountId); reverse.set(row.playerId,accounts);
    }
  }
  const resolved=new Map();
  for(const [account,items] of byAccount) {
    const {playerId}=resolveIdentity(items,account,null);
    if(playerId && reverse.get(playerId)?.size===1) resolved.set(account,playerId);
  }
  return resolved;
}

const numeric=(a,b)=>BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0;
const byTime=(a,b)=>a.end-b.end || numeric(a.id,b.id);
export function indexCandidates(maps, identities) {
  const byAccount=new Map(), excluded={unknownSeries:0,incompleteSlots:0,unresolvedPlayers:0}, available={cache:0,fetch:0};
  for(const m of maps) {
    if(!/^[1-9]\d*$/.test(m.series_id)) {excluded.unknownSeries++;continue;}
    if(!verifiedSlots(m.slots)) {excluded.incompleteSlots++;continue;}
    const accounts=m.slots.map(p=>p[1]),players=accounts.map(a=>identities.get(a));
    if(players.includes(undefined) || new Set(players).size!==10) {excluded.unresolvedPlayers++;continue;}
    const map={id:m.match_id,start:m.start_time,end:m.start_time+m.duration,source:m.source};
    assert(m.duration>0 && Number.isSafeInteger(map.end));
    available[map.source]++;
    for(const account of accounts) {
      const list=byAccount.get(account)??[];
      list.push(map); byAccount.set(account,list);
    }
  }
  for(const list of byAccount.values()) list.sort(byTime);
  return {byAccount,available,excluded};
}

// Counts above the floor cannot change whether a lineup can clear it.
export function assess(accounts, short, cutoffUs, byAccount) {
  const selection={cache:new Set(),fetch:new Set()},blocked=[];
  let localReady=true,cacheReady=true;
  for(const account of accounts) {
    const credit=short.get(account)??minimum;
    assert(Number.isInteger(credit) && credit>=0 && credit<=minimum);
    if(credit===minimum) continue;
    localReady=false;
    const eligible=(byAccount.get(account)??[]).filter(m=>BigInt(m.start)*1000000n<cutoffUs && BigInt(m.end)*1000000n<cutoffUs);
    const cached=eligible.filter(m=>m.source==='cache').slice(0,minimum-credit);
    const need=minimum-credit-cached.length;
    const missing=eligible.filter(m=>m.source==='fetch').slice(0,need);
    if(need) cacheReady=false;
    if(missing.length<need) blocked.push({account,local:credit,cache:cached.length,fetch:missing.length,stillNeeded:need-missing.length});
    for(const m of cached) selection.cache.add(m.id);
    for(const m of missing) selection.fetch.add(m.id);
  }
  return {localReady,cacheReady,possible:!blocked.length,blocked,
    cache:blocked.length?[]:[...selection.cache].sort(numeric),fetch:blocked.length?[]:[...selection.fetch].sort(numeric)};
}

async function build() {
  const policy=await pinned(policyPath);
  const pages=await pinned(prefix+'bo3-history-pages.json'),uniform=await pinned(prefix+'bo3-uniform-history.json');
  const inv=await pinned(inventoryPath,pages.inventorySha256);
  assert.equal(pages.inventorySha256,uniform.sources[inventoryPath]);
  const supplement=await pinned(linksPath);
  assert.equal(supplement.revision,inv.source.identityRevision);
  assert.equal(supplement.snapshotAt,inv.source.request.snapshotAt);
  assert.equal(supplement.inventorySha256,pages.inventorySha256);
  const identities=identityLookup([...inv.source.identities,...supplement.extra],supplement.snapshotAt);
  const original=identityLookup(inv.source.identities,supplement.snapshotAt);
  for(const [a,p] of original) assert.equal(identities.get(a),p,'supplement changes existing credit');
  const needed=new Map();
  for(const id of pages.groups.cachedOnly) needed.set(id,'cache');
  for(const id of [...pages.groups.missingCompleteSlots,...pages.groups.missingIncompleteSlots]) needed.set(id,'fetch');
  const maps=new Map();
  const recent=await pinned(prefix+'bo3-history-pages-source.json.gz',pages.sourceSha256);
  const old=await pinned(prefix+'bo3-gap-source.json.gz',pages.gapSourceSha256);
  for(const page of [...recent,...old.pages]) {
    assert.equal(sha(page.content),page.payloadSha256);
    for(const m of JSON.parse(page.content).rows) if(needed.has(m.match_id)) {
      const candidate={...m,source:needed.get(m.match_id)};
      if(maps.has(m.match_id)) assert.deepEqual(maps.get(m.match_id),candidate);
      maps.set(m.match_id,candidate);
    }
  }
  assert.equal(maps.size,needed.size);
  const full=indexCandidates(maps.values(),identities),frozen=indexCandidates(maps.values(),original);
  const baseline=new Map(uniform.rows.map(r=>[r.seriesId,r]));
  const rows=[],cache=new Set(),fetch=new Set();
  for(const scope of ['wallachia','four-edition']) {
    const path=prefix+scope+'-bo3-registration.json',reg=await pinned(path,uniform.sources[path]);
    for(const r of reg.rows.filter(r=>r.included)) {
      const before=baseline.get(r.seriesId),s=r.scenario;
      assert.equal(before.cutoffAtUs,s.cutoffAtUs);
      const accounts=[...s.teamA,...s.teamB].map(p=>p.accountId);
      assert.equal(new Set(accounts).size,10);
      const missing=accounts.filter(a=>!identities.has(a));
      assert.equal(missing.length>0,before.status==='identity_unavailable','target identity status changed');
      const ref={edition:r.edition,seriesId:r.seriesId,cutoffAtUs:s.cutoffAtUs};
      if(missing.length) {rows.push({...ref,identityBlocked:missing});continue;}
      assert.equal(new Set(accounts.map(a=>identities.get(a))).size,10);
      assert(before.short.every(p=>accounts.includes(p.accountId)));
      const short=new Map(before.short.map(p=>[p.accountId,p.maps]));
      const result=assess(accounts,short,BigInt(s.cutoffAtUs),full.byAccount);
      const frozenOnly=assess(accounts,short,BigInt(s.cutoffAtUs),frozen.byAccount);
      assert.equal(result.localReady,before.status==='history_ready');
      rows.push({...ref,...result,withoutSupplement:frozenOnly.possible});
      result.cache.forEach(id=>cache.add(id)); result.fetch.forEach(id=>fetch.add(id));
    }
  }
  function stats(group) {
    return {scenarios:group.length,identityBlocked:group.filter(r=>r.identityBlocked).length,
      localReady:group.filter(r=>r.localReady).length,cacheCeiling:group.filter(r=>r.cacheReady).length,
      fullCeiling:group.filter(r=>r.possible).length,withoutSupplementCeiling:group.filter(r=>r.withoutSupplement).length,
      stillShort:group.filter(r=>r.blocked?.length).length};
  }
  const queue={cachedIds:[...cache].sort(numeric),downloadIds:[...fetch].sort(numeric)};
  // Replay the reduced queue alone to ensure every claimed reachable scenario is covered.
  const selected=new Set([...cache,...fetch]);
  const queueIndex=indexCandidates([...maps.values()].filter(m=>selected.has(m.match_id)),identities);
  for(const row of rows.filter(r=>!r.identityBlocked)) {
    const short=new Map(baseline.get(row.seriesId).short.map(p=>[p.accountId,p.maps]));
    const replay=assess([...short.keys()],short,BigInt(row.cutoffAtUs),queueIndex.byAccount);
    assert.equal(replay.possible,row.possible);
  }
  assert.equal(rows.length,215);
  return {format:'bo3-history-coverage-queue-v1',sources,codeSha256:sha(await readFile(new URL(import.meta.url))),
    policy:policy.version,minimum,inventoryRevision:supplement.revision,eligibleCandidates:full.available,excluded:full.excluded,
    inventoryOnlyCandidates:frozen.available,denominator:uniform.totals.allSeries,summary:stats(rows),
    editions:Object.fromEntries([...new Set(rows.map(r=>r.edition))].map(e=>[e,stats(rows.filter(r=>r.edition===e))])),
    queue,rows,targetOutcomesScored:false,requestedFullResponses:0,activated:false};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode=process.argv[2];
  assert(['registry','check-registry','build','verify'].includes(mode));
  if(mode==='registry' || mode==='check-registry') {
    const bytes=JSON.stringify(await registrySupplement(),null,2)+'\n';
    if(mode==='registry') await writeFile(linksPath,bytes,{flag:'wx'});
    else assert.equal(await readFile(linksPath,'utf8'),bytes);
    console.log(mode,sha(bytes));
  } else {
    const report=await build(),bytes=JSON.stringify(report,null,2)+'\n';
    if(mode==='build') await writeFile(reportPath,bytes,{flag:'wx'});
    else assert.equal(await readFile(reportPath,'utf8'),bytes);
    console.log(mode,report.summary,report.eligibleCandidates,report.excluded,report.queue.cachedIds.length,report.queue.downloadIds.length);
  }
}
