import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { readSource, sha, study } from './bo3-gap-source.mjs';
import { cache, cached } from './wallachia-prior-replay-inputs.mjs';
import { verifiedSlots } from './bo3-summer-screen.mjs';

const prefix = 'docs/evidence/s3-09-';
const output = prefix + 'bo3-history-volume.json';
const policyPath = 'tools/research/bo3-history-volume-policy.json';
const hashes = {
  [policyPath]: 'a4ffdfff04a05093195d1c795114c8322085696151f7849e8e56968d6d07cc3e',
  [prefix+'bo3-uniform-history.json']: '314bf73b2af5323889cbf79d740854bb99787cf1921ee90cfaa051be5a5497b7',
  [prefix+'wallachia-public-inputs.json.gz']: 'eabf0361d8183fd9969e9b05bd950350292965dd6deb4565fbb6912dc4185e0e',
  [prefix+'wallachia-extended-priors.json.gz']: '33f92636e328062180ce46d0ba42041bbe333aa3bcfacf63bce3920721b575e7',
  [prefix+'four-edition-prior-discovery.json.gz']: '9254f157bacf75b75f342726a52502995168b862c505da83034329c11675cab1',
};
const numeric = (a,b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
async function load(path, hash = hashes[path]) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes),hash,path);
  return JSON.parse(path.endsWith('.gz') ? gunzipSync(bytes) : bytes);
}

// All endpoints are integer completion seconds, lower inclusive and upper exclusive.
export function uncovered(from, until, completed) {
  let cursor = from;
  const missing = [];
  for (const [lo,hi] of [...completed].sort((a,b)=>a[0]-b[0])) {
    assert(hi >= lo);
    if (hi <= cursor || lo >= until) continue;
    if (lo > cursor) missing.push([cursor,lo]);
    cursor = Math.min(until, Math.max(hi,cursor));
  }
  if (cursor < until) missing.push([cursor,until]);
  return missing;
}

export function pagesFor(count, size) {
  assert(Number.isSafeInteger(count) && count >= 0 && Number.isSafeInteger(size) && size > 0);
  return Math.floor(count / size) + 1;
}

async function plan(savedCacheIds) {
  const policy = await load(policyPath), uniform = await load(prefix+'bo3-uniform-history.json');
  const start = Date.parse(policy.fromStartInclusive) / 1000;
  assert.equal(BigInt(start)*1000000n,BigInt(uniform.historyFromUs));
  const windows = new Map(), editions = new Set(), series = new Set(), held = new Set();
  for (const scope of ['wallachia','four-edition']) {
    const path = prefix+scope+'-bo3-registration.json', reg = await load(path,uniform.sources[path]);
    for (const id of reg.window.editionIds) editions.add(id);
    for (const r of reg.rows) {
      series.add(r.seriesId);
      r.mapIds.forEach(id=>held.add(id));
      if (!r.included) continue;
      const cutoff = Number(BigInt(r.scenario.cutoffAtUs)/1000000n);
      assert.equal(BigInt(cutoff)*1000000n,BigInt(r.scenario.cutoffAtUs));
      const accounts = [...r.scenario.teamA,...r.scenario.teamB].map(p=>p.accountId);
      assert.equal(new Set(accounts).size,10);
      for (const id of accounts) windows.set(id,Math.max(windows.get(id) ?? 0,cutoff));
    }
  }
  const coverage = new Map([...windows.keys()].map(id=>[id,[]]));
  const maps = new Map();
  function record(id, league, at, end, accounts, source, indexed = false, slotsVerified = false) {
    id = String(id);
    if (held.has(id) || editions.has(String(league)) || !league || at < start || end <= at) return;
    const relevant = accounts.filter(a=>windows.has(a) && end < windows.get(a));
    if (!relevant.length) return;
    const row = maps.get(id) ?? { id, league: String(league), start: at, end, accounts: new Set(), sources: new Set(), indexed: false, slotsVerified: false };
    assert(row.league === String(league) && row.start === at && row.end === end, 'archive disagreement '+id);
    for (const a of relevant) row.accounts.add(a);
    row.sources.add(source);
    row.indexed ||= indexed;
    row.slotsVerified ||= slotsVerified;
    maps.set(id,row);
  }
  const gap = await readSource(await study());
  assert.equal(gap.sourceSha256,'03a8ad4fbd724e5a68a5564672c28aeb2cb34d7d9c82b5f2dbc28d545fc6b8ee');
  // The archived SQL queried the entire min..max envelope per account, including gaps between series.
  const envelopes = new Map();
  for (const g of gap.intervals) {
    const prev = envelopes.get(g.account) ?? [Infinity,-Infinity];
    envelopes.set(g.account,[Math.min(prev[0],g.after+1),Math.max(prev[1],g.before)]);
  }
  for (const [id,interval] of envelopes) coverage.get(id)?.push(interval);
  for (const m of gap.maps.values()) if (!series.has(m.series_id)) {
    record(m.match_id,m.leagueid,m.start_time,m.start_time+m.duration,m.slots.map(p=>p[1]),'gap',true,verifiedSlots(m.slots));
  }
  const prior = await load(prefix+'wallachia-public-inputs.json.gz');
  for (const file of prior.filter(f=>f.path.includes('-prior-'))) {
    assert.equal(sha(file.content),file.sha256);
    const data = JSON.parse(file.content);
    if (file.path.includes('-lineups-')) {
      for (const m of data.rows) record(m.match_id,m.leagueid,m.start_time,m.end_time,[m.account_id],'wallachiaSlots');
    } else {
      for (const m of data.rows) record(m.match_id,m.leagueid,m.start_time,m.end_time,[m.account],'wallachiaTop5');
      // Only a genuinely empty, broader query proves this prefix contains no candidate.
      for (const [,id,cut] of data.query.matchAll(/\((\d+)::bigint,(\d+)\)/g)) {
        if (!data.rows.some(m=>m.account===id)) coverage.get(id)?.push([start+1,Number(cut)]);
      }
    }
  }
  const extended = await load(prefix+'wallachia-extended-priors.json.gz');
  for (const receipt of extended.receipts) {
    assert.equal(sha(receipt.raw),receipt.sha256);
    for (const m of JSON.parse(receipt.raw).rows) record(m.match_id,m.leagueid,m.start_time,m.end_time,m.players,'wallachiaTop40');
  }
  const four = await load(prefix+'four-edition-prior-discovery.json.gz');
  for (const m of four.receipt.rows) record(m.match_id,m.leagueid,m.start_time,m.end_time,m.slots.map(p=>p[1]),'fourEditionTop25');

  const invPath = '.tools/s309-wallachia-local-inventory-r1.json';
  const inv = await load(invPath,uniform.sources[invPath]);
  const leagues = new Map(inv.metadata.map(r=>[r.matchId,r.leagueId]));
  const inInventory = new Set(inv.source.candidates.map(m=>m.matchId));
  for (const m of inv.source.candidates) if (m.isPro && m.endedAtUs && m.ingestState==='accepted') {
    record(m.matchId,leagues.get(m.matchId),Number(BigInt(m.startedAtUs)/1000000n),Number(BigInt(m.endedAtUs)/1000000n),
      m.players.map(p=>p.sourceAccountId),'inventory');
  }
  const ids = savedCacheIds ?? (await readdir(cache)).filter(n=>/^\d+\.json\.gz$/.test(n)).map(n=>n.split('.')[0]).sort(numeric);
  const cacheHashes = {};
  for (const id of ids) {
    const obs = await cached(id), m = obs.data;
    assert.equal(String(m.match_id),id);
    cacheHashes[id] = obs.source.payloadSha256;
    if (!series.has(String(m.series_id)) && m.lobby_type===1 && typeof m.radiant_win==='boolean') {
      record(id,m.leagueid,m.start_time,m.start_time+m.duration,m.players.map(p=>String(p.account_id)),'cachedDetail');
    }
  }

  const accounts = [...windows.keys()].sort(numeric).map(account=>{
    const until = windows.get(account), complete = coverage.get(account);
    return { account, until, missing: uncovered(start+1,until,complete) };
  });
  const intervals = accounts.flatMap(r=>r.missing.map(([lo,hi])=>({account:r.account,lo,hi})));
  const batches = [];
  for (let i=0;i<intervals.length;i+=policy.batchIntervals) {
    const batch = intervals.slice(i,i+policy.batchIntervals);
    const known = [...maps.values()].filter(m=>m.indexed && batch.some(b=>m.accounts.has(b.account) && m.end>=b.lo && m.end<b.hi)).length;
    batches.push({ intervals: batch, knownIndexedMaps: known, minimumPages: pagesFor(known,policy.distinctMapsPerPage) });
  }
  const rows = [...maps.values()].sort((a,b)=>numeric(a.id,b.id)).map(m=>({ id:m.id, sources:[...m.sources].sort(),
    indexed:m.indexed, slotsVerified:m.slotsVerified, localRecord:inInventory.has(m.id), cachedDetail:Object.hasOwn(cacheHashes,m.id) }));
  const unseen = rows.filter(r=>!r.localRecord && !r.cachedDetail);
  const noCoverage = accounts.filter(r=>r.missing.length===1 && r.missing[0][0]===start+1 && r.missing[0][1]===r.until).length;
  return { format:'bo3-systematic-history-volume-v1', policy:policy.version, hashes, inventorySha256:uniform.sources[invPath],
    gapSourceSha256:gap.sourceSha256, codeSha256:sha(await readFile(new URL(import.meta.url))), cacheHashes,
    fromStartInclusive:start, reservedEditions:[...editions].sort(numeric), targetSeries:uniform.totals.selectedScenarios,
    accounts, batches, rows, summary:{ accounts:accounts.length, entireWindow:accounts.filter(r=>!r.missing.length).length,
      noWindowCoverage:noCoverage, partialWindow:accounts.filter(r=>r.missing.length).length-noCoverage,
      missingIntervals:intervals.length, batches:batches.length, discoveryMinimum:batches.reduce((s,b)=>s+b.minimumPages,0),
      knownDistinct:rows.length, localRecords:rows.filter(r=>r.localRecord).length, cachedOnly:rows.filter(r=>!r.localRecord && r.cachedDetail).length,
      missingKnownDetails:unseen.length, confirmedMissingDetails:unseen.filter(r=>r.indexed && r.slotsVerified).length },
    providerRequestsMade:0, exactRemoteVolume:null, deployable:false };
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  assert(['build','verify'].includes(mode));
  const old = mode==='verify' ? JSON.parse(await readFile(output)) : null;
  const report = await plan(old ? Object.keys(old.cacheHashes).sort(numeric) : undefined);
  if (old) assert.deepEqual(report,old);
  else await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(mode,report.summary);
}
