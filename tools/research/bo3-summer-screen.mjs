import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { canonicalContextJson, prepareReleaseHistory, resolveIdentity } from '../../packages/db/dist/index.js';
import { createV1FeatureBuilder } from '../../packages/prediction/dist/v1-features.js';

const root = new URL('../../', import.meta.url);
const sha = value => createHash('sha256').update(value).digest('hex');
const pairKey = id => JSON.stringify(['opendota',id]);
const sameMaps = (left, right) => left.length === right.length && left.toSorted().every((id,i) => id === right.toSorted()[i]);

export function groupsFrom(rows, league) {
  const result = new Map(), seen = new Set();
  for (const r of rows.filter(r => String(r.leagueid) === league && r.series_type === 1)) {
    assert(/^[1-9]\d*$/.test(r.match_id) && !seen.has(r.match_id) && /^[1-9]\d*$/.test(r.series_id));
    assert(Number.isSafeInteger(r.start_time) && r.start_time > 0);
    seen.add(r.match_id);
    if (!result.has(r.series_id)) result.set(r.series_id, []);
    result.get(r.series_id).push(r);
  }
  for (const maps of result.values()) maps.sort((a,b) => a.start_time-b.start_time || Number(BigInt(a.match_id)-BigInt(b.match_id)));
  return result;
}

export function verifiedSlots(lineup) {
  const slots = [0,1,2,3,4,128,129,130,131,132];
  return Array.isArray(lineup) && lineup.length === 10 &&
    lineup.every((p,i) => Array.isArray(p) && p.length === 2 && p[0] === slots[i] && typeof p[1] === 'string' && /^[1-9]\d*$/.test(p[1]) && BigInt(p[1]) < 4294967295n) &&
    new Set(lineup.map(p => p[1])).size === 10;
}

export function windows(editions,policy) {
  const results = [];
  for (let mask=1;mask<2**editions.length;mask++) {
    const selected=editions.filter((_,i)=>mask & (1<<i));
    if (selected.length<policy.minimumEventsPerFormat) continue;
    const observed=selected.reduce((s,e)=>s+e.observed,0),upper=selected.reduce((s,e)=>s+e.upper,0);
    results.push({ leagues:selected.map(e=>e.league),observed,upper,
      viable:upper>=Math.max(policy.minimumSeriesPerFormat,Math.ceil(observed*policy.minimumCoverage)) });
  }
  return results;
}

async function screen() {
  const digests = {};
  async function input(path, expected) {
    const bytes = await readFile(new URL(path,root));
    digests[path] = sha(bytes);
    if (expected) assert.equal(digests[path], expected, path);
    return JSON.parse(path.endsWith('.gz') ? gunzipSync(bytes) : bytes);
  }
  const source = await input('docs/evidence/s3-09-bo3-summer-sources.json.gz','a131421473f606c5467dcf2f64d2a6814bc97c43d4c62d00957459da3f789127');
  const archive = (await input('.tools/s304-series-reconciliation-r1.json','ddffc46af97c411bba20e5d3c407a30584f8be076e8511f866df3eb73173c9e3')).result.ledger;
  const floor = await input('.tools/s304-dl30-exposure-ids-r2.json','d59ce0535a1a522b7ba517d62bd85a6fa7059b6d6a465359892718ba7c46b8d7');
  const old = await input('docs/evidence/s3-09-series-exposure-review-r3.json','86cee1b6ad83ab110f7f0bd4f3f4b898ff92057303601e4b5a424219d52a7b18');
  const pairing = await input('docs/evidence/s3-09-ewc-pairing-ids.json');
  const summerMaps = new Map(source.openDota.rows.filter(r=>r.leagueid===18375 && r.series_type===1).map(r=>[r.match_id,r]));
  for (const r of pairing.rows) {
    const map=summerMaps.get(r.map);
    assert(map && map.series_id===r.series && map.start_time===r.start);
  }
  const joint=pairing.rows.filter(r=>new Set(r.clubs).size===2);
  assert.equal(new Set(joint.map(r=>r.series)).size,1,'ambiguous pairing');
  const firstJoint=Math.min(...joint.map(r=>r.start));
  const revealedSeries=[...new Set(pairing.rows.filter(r=>r.start<=firstJoint).map(r=>r.series))].sort();
  const profile = await input('docs/evidence/s3-09-wallachia-profile-elo.json');
  const priorInventory = await input(profile.inventory.path,profile.inventory.sha256);
  const { history, inventory } = prepareReleaseHistory(await input('.tools/s309-summer-history-current.json','715e476233bb31c6ee5ca5480489f8d5908edca970de525ea45a68ea3d5b8d87'));
  assert(!history.syntheticOnly);
  assert(Date.parse(inventory.source.request.snapshotAt)>=Date.parse(source.openDota.fetchedAt),'history snapshot predates lineup receipt');
  const inventories = [inventory,priorInventory];
  const knownMaps = new Set([...floor.mapIds,...archive.mapIds,...old.mapIds,...inventories.flatMap(i=>i.source.candidates.map(m=>m.matchId))]);
  const knownSeries = new Set([...floor.canonicalSeriesKeys,...archive.canonicalSeriesKeys,...old.seriesKeys,...revealedSeries.map(pairKey),
    ...inventories.flatMap(i=>i.source.aliases.map(a=>JSON.stringify([a.provider,a.providerSeriesId])))]);
  const overlaps = (id, maps) => knownSeries.has(pairKey(id)) || maps.some(m => knownMaps.has(m));
  const targetMaps = new Set(source.openDota.rows.map(m=>m.match_id));
  for (const v of Object.values(source.valve)) for (const g of [...v.rows.nodes,...v.rows.series])
    for (const id of g.maps) targetMaps.add(id);
  const prior = history.maps.filter(m=>!targetMaps.has(m.matchId));
  const accounts = new Map();
  function readiness(first) {
    if (!verifiedSlots(first.lineup)) return { ready:false, reasons:['INCOMPLETE_FIRST_MAP_ACCOUNTS'] };
    const players = first.lineup.map(([,accountId]) => {
      if (!accounts.has(accountId)) accounts.set(accountId,resolveIdentity(history.identities,accountId,null).playerId);
      return { accountId, playerId:accounts.get(accountId) };
    });
    if (players.some(p=>!p.playerId) || new Set(players.map(p=>p.playerId)).size !== 10)
      return { ready:false, reasons:['TEN_VERIFIED_IDENTITIES_REQUIRED'] };
    const cutoff = BigInt(first.start_time)*1000000n;
    const maps = prior.filter(m=>BigInt(m.startedAtUs)<cutoff && BigInt(m.completedAtUs)<cutoff);
    const body = { ...history,maps };
    delete body.sourceFingerprint;
    const result = createV1FeatureBuilder({ ...body,sourceFingerprint:sha(canonicalContextJson(body)) })({
      schemaVersion:1, cutoffAtUs:String(cutoff),targetMatchId:first.match_id,teamA:players.slice(0,5),teamB:players.slice(5),
      lineup:{ basis:'actual_lineup_reconstructed',source:'opendota_first_observed_map',
        selectedAtUs:String(BigInt(Date.parse(source.openDota.fetchedAt))*1000n),revision:source.openDota.sha256 } });
    return { ready:result.status==='ready',reasons:result.reasons, minimumPriorMaps:result.coverage.minimumPlayerMaps };
  }
  const editions = {};
  for (const id of ['18375','18359']) {
    const v = source.valve[id].rows;
    const rows = [...groupsFrom(source.openDota.rows,id)].map(([seriesId,maps]) => {
      const mapIds = maps.map(m=>m.match_id);
      const valveSeries = v.series.filter(s=>s.id===seriesId && sameMaps(s.maps,mapIds));
      const nodes = v.nodes.filter(n=>n.seriesId===seriesId && sameMaps(n.maps,mapIds));
      return { seriesId,mapIds,firstMapId:mapIds[0],archiveOverlap:overlaps(seriesId,mapIds),
        exactMembership:mapIds.length>=2 && mapIds.length<=3 && valveSeries.length===1 && nodes.length===1,
        input:readiness(maps[0]) };
    });
    const editionExposed = id==='18359';
    editions[id] = { name:v.name,editionExposed, observedBo3:rows.length, valveBo3Records:v.series.length,
      completedBo3Nodes:v.nodes.length, nodesWithoutMaps:v.nodes.filter(n=>!n.maps.length).length,
      overlap:rows.filter(r=>r.archiveOverlap).length, localInputsReady:rows.filter(r=>r.input.ready).length,
      potentialWithHistory:rows.filter(r=>!editionExposed&&!r.archiveOverlap&&r.exactMembership&&r.input.ready).length, rows };
  }
  const autumn = await input('docs/evidence/s3-09-bo3-autumn-scope.json');
  const ceiling = autumn.counts.map(c=>{
    const groups = groupsFrom(autumn.source.rows,c.league);
    assert.equal(groups.size,c.observedBo3);
    return { league:c.league,observed:groups.size,upper:[...groups].filter(([id,g])=>!overlaps(id,g.map(m=>m.match_id))).length };
  });
  const ewc = editions['18375'];
  ceiling.push({league:'18375',observed:ewc.observedBo3,upper:ewc.rows.filter(r=>!r.archiveOverlap).length});
  const policy = (await input('tools/research/series-validation-policy.json')).evaluation;
  const candidateWindows = windows(ceiling,policy);
  // Three previously screened 2026 editions still had candidates after the Essence III exposure.
  const previous = (await input('docs/evidence/s3-09-bo3-2026-candidates.json')).editions;
  const corrections = (await input('docs/evidence/s3-09-bo3-2026-membership-and-rosters.json')).membership.corrections;
  const additional = ['20009','19102','20395'].map(id=>{
    const e = previous.find(r=>r.leagueId===id);
    const upper = e.candidates.filter(c=>{
      const fixed = corrections.find(r=>r.leagueId===id && r.seriesId===c.seriesId);
      return !overlaps(c.seriesId,fixed?.observedMapIds ?? c.mapIds);
    }).length;
    return {league:id,observed:e.observedBo3,upper};
  });
  const all = [...ceiling,...additional];
  const possible = windows(all,policy).filter(w=>w.viable);
  return { format:'bo3-summer-2025-screen-v1', inputs:digests, snapshotAt:inventory.source.request.snapshotAt,
    exposureNotes:{'18359':'Public search returned scores and final placements. Exclude entire edition from independent evaluation.',
      '18375':{reason:'Search disclosed a playoff pairing. Exclude its series and all earlier observed BO3 of either team.',revealedSeries}},
    editions,ceiling,candidateWindows,crossYear:{additional,possible,lineupCoverageVerified:false},targetSeriesScored:0,registered:false };
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,...extra]=process.argv.slice(2);
  assert(['build','verify'].includes(mode) && !extra.length);
  const result=await screen();
  const path=new URL('docs/evidence/s3-09-bo3-summer-screen.json',root);
  if (mode==='build') await writeFile(path,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  else assert.deepEqual(result,JSON.parse(await readFile(path)));
  console.log(JSON.stringify(Object.values(result.editions).map(({rows,...summary})=>summary)));
  console.log(JSON.stringify(result.ceiling),result.candidateWindows.filter(w=>w.viable).length);
}
