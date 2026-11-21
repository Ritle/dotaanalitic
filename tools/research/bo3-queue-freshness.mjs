import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { canonicalContextJson, prepareReleaseHistory } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';
import { identityLookup, indexCandidates } from './bo3-history-queue.mjs';
import { earlierMaps, allowedMaps } from './bo3-uniform-history.mjs';
import { pinned, saveOnce, queueHash, queuePath } from './bo3-history-queue-details.mjs';
import { cached } from './wallachia-prior-replay-inputs.mjs';
import { sha } from './bo3-gap-source.mjs';

const base='docs/evidence/s3-09-bo3-';
const coverageHash='1d20a9385fca2ad7ba553795054274cbf143c210b54aaf377abcf4e802ad81f4';
const volumeHash='57e18013c2ae0e4214302b61fe97ea1c5632758704183509421cb99de14c768c';
const us=seconds=>BigInt(seconds)*1000000n;
const numeric=(a,b)=>BigInt(a)<BigInt(b)?-1:BigInt(a)>BigInt(b)?1:0;

// An equal completion time provides no freshness gain. Prefer a cached response
// and then the smaller numeric ID only to break ties among newer candidates.
export function newerMap(candidates,usedEndUs,cutoffUs) {
  let best=null;
  for(const m of candidates) {
    const end=us(m.end);
    if(us(m.start)>=cutoffUs || end>=cutoffUs || end<=usedEndUs) continue;
    if(!best || m.end>best.end || (m.end===best.end && (m.source!==best.source
      ? m.source==='cache' : numeric(m.id,best.id)<0))) best=m;
  }
  return best;
}
function median(values) {
  if(!values.length) return null;
  const a=values.toSorted((x,y)=>x-y),i=Math.floor(a.length/2);
  return a.length%2?a[i]:(a[i-1]+a[i])/2;
}
export function summarize(rows) {
  const players=rows.flatMap(r=>r.players),gains=players.filter(p=>p.newer);
  const cache=new Set(),fetch=new Set();
  for(const p of gains) (p.newer.source==='cache'?cache:fetch).add(p.newer.id);
  return {series:rows.length,playerSeries:players.length,uniqueAccounts:new Set(players.map(p=>p.accountId)).size,
    seriesWithGain:rows.filter(r=>r.players.some(p=>p.newer)).length,
    allTenGain:rows.filter(r=>r.players.every(p=>p.newer)).length,playerSeriesWithGain:gains.length,
    cacheIds:[...cache].sort(numeric),fetchIds:[...fetch].sort(numeric),
    medianUsedAgeDays:median(players.map(p=>p.usedAgeDays)),
    medianPossibleAgeDays:median(players.map(p=>p.possibleAgeDays)),medianGainDaysAmongImproved:median(gains.map(p=>p.usedAgeDays-p.possibleAgeDays))};
}
async function build() {
  const coverage=await pinned(base+'queue-coverage.json',coverageHash);
  const receipt=await pinned(base+'queue-import.json',coverage.receiptSha256),snapshot=receipt.phases.full.inventory;
  const {history,inventory}=prepareReleaseHistory(await pinned(snapshot.path,snapshot.sha256));
  assert(!history.syntheticOnly && receipt.queueHash===queueHash);
  const queue=await pinned(queuePath,queueHash);
  const source=path=>pinned(path,queue.sources[path]);
  const pages=await source(base+'history-pages.json'),uniform=await source(base+'uniform-history.json');
  const supplement=await source(base+'history-queue-identities.json');
  assert.equal(supplement.revision,inventory.source.identityRevision);
  const ids=identityLookup(history.identities,inventory.source.request.snapshotAt);
  const archiveIds=identityLookup([...history.identities,...supplement.extra],inventory.source.request.snapshotAt);
  for(const [id,player] of ids) assert.equal(archiveIds.get(id),player);
  const reserved={maps:new Set(),series:new Set(),editions:new Set()},targets=new Map();
  for(const [path,hash] of Object.entries(uniform.sources).filter(([p])=>p.endsWith('-registration.json'))) {
    const reg=await pinned(path,hash);
    for(const e of reg.window.editionIds) reserved.editions.add(e);
    for(const r of reg.rows) {
      assert(!reserved.series.has('opendota:'+r.seriesId));
      reserved.series.add('opendota:'+r.seriesId);r.mapIds.forEach(id=>reserved.maps.add(id));
      if(r.included) targets.set(r.seriesId,r);
    }
  }
  const local=new Set(inventory.source.candidates.map(m=>m.matchId));
  const sourceById=new Map();
  for(const [key,group] of Object.entries(pages.groups)) for(const id of group) {
    assert(!sourceById.has(id));
    if(key==='local') assert(local.has(id));
    sourceById.set(id,local.has(id)?'inventory':key==='cachedOnly'?'cache':'fetch');
  }
  const observations=new Map();
  const recent=await pinned(base+'history-pages-source.json.gz',pages.sourceSha256);
  const old=await pinned(base+'gap-source.json.gz',pages.gapSourceSha256);
  for(const page of [...recent,...old.pages]) {
    assert.equal(sha(page.content),page.payloadSha256);
    for(const m of JSON.parse(page.content).rows) if(sourceById.has(m.match_id)) {
      if(observations.has(m.match_id)) assert.deepEqual(observations.get(m.match_id),m);
      else observations.set(m.match_id,m);
    }
  }
  assert.equal(observations.size,pages.combinedUnique);
  const candidates=[];
  for(const [id,m] of observations) {
    if(sourceById.get(id)==='inventory') continue;
    assert(m.lobby_type===1 && ['professional','premium'].includes(m.tier) && /^[1-9]\d*$/.test(m.leagueid));
    assert(!reserved.maps.has(id) && !reserved.series.has('opendota:'+m.series_id) && !reserved.editions.has(m.leagueid));
    assert(us(m.start_time)>=BigInt(history.warmupFromAtUs));
    candidates.push({...m,source:sourceById.get(id)});
  }
  const indexed=indexCandidates(candidates,archiveIds);
  const allowed=allowedMaps(history.maps,inventory.metadata,reserved);
  const maps=new Map(allowed.map(m=>[m.matchId,m])),rows=[];
  for(const ref of coverage.rows.filter(r=>r.full.featureStatus==='ready')) {
    const target=targets.get(ref.seriesId),s=target.scenario,cutoff=BigInt(s.cutoffAtUs);
    assert.equal(s.cutoffAtUs,ref.cutoffAtUs);assert.equal(target.edition,ref.edition);
    const body={...history,maps:earlierMaps(allowed,s.cutoffAtUs)};
    delete body.sourceFingerprint;
    const side=team=>team.map(({accountId})=>({accountId,playerId:ids.get(accountId)}));
    const f=createV1FeatureBuilder({...body,sourceFingerprint:sha(canonicalContextJson(body))})(
      {...s,teamA:side(s.teamA),teamB:side(s.teamB)});
    assert.equal(f.fingerprint,ref.full.fingerprint);
    const players=[];
    const latest=new Map(),accounts=new Set([...s.teamA,...s.teamB].map(p=>p.accountId));
    for(const id of f.history.usedMatchIds) {
      const m=maps.get(id);
      for(const {accountId} of [...m.teamA,...m.teamB]) if(accounts.has(accountId)) {
        const prior=latest.get(accountId),end=BigInt(m.completedAtUs);
        if(!prior || end>BigInt(prior.completedAtUs) ||
           (end===BigInt(prior.completedAtUs) && numeric(id,prior.id)<0)) latest.set(accountId,{id,completedAtUs:m.completedAtUs});
      }
    }
    assert.equal(latest.size,10);
    for(const accountId of accounts) {
      const used=latest.get(accountId),end=BigInt(used.completedAtUs);
      const m=newerMap(indexed.byAccount.get(accountId)??[],end,cutoff);
      const newer=m?{id:m.id,completedAtUs:String(us(m.end)),source:m.source}:null;
      const days=t=>Number(cutoff-t)/86400000000;
      players.push({accountId,used,newer,usedAgeDays:days(end),possibleAgeDays:days(m?us(m.end):end)});
    }
    rows.push({seriesId:ref.seriesId,edition:ref.edition,cutoffAtUs:s.cutoffAtUs,featureSha256:f.fingerprint,players});
  }
  const totals=summarize(rows);
  assert.equal(totals.series,coverage.summary.full.featureReady);
  const plan=await pinned(base+'history-volume.json',volumeHash);
  for(const id of totals.cacheIds) {
    const obs=await cached(id);
    assert.equal(sha(obs.rawBody),plan.cacheHashes[id]);assert.equal(String(obs.data.match_id),id);
  }
  return {format:'bo3-queue-player-freshness-v1',coverageHash,queueHash,volumeHash,inventory:snapshot,denominator:coverage.denominator,
    codeSha256:sha(await readFile(new URL(import.meta.url))),archiveDistinct:observations.size,alreadyInSnapshot:observations.size-candidates.length,
    metadataEligible:indexed.available,metadataExcluded:indexed.excluded,totals,rows,
    requestedFullResponses:0,targetOutcomesScored:false,developmentOnly:true,activated:false};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode=process.argv[2];assert(['build','verify'].includes(mode));
  const report=await build(),file=base+'queue-freshness.json',bytes=JSON.stringify(report,null,2)+'\n';
  if(mode==='build') await saveOnce(file,bytes); else assert.equal(await readFile(file,'utf8'),bytes);
  const t=report.totals; console.log(mode,t.series,t.seriesWithGain,t.playerSeriesWithGain,t.cacheIds.length,t.fetchIds.length,sha(bytes));
}
