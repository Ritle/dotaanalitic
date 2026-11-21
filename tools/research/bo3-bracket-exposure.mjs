import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { id, sha } from './exposure-ledger-core.mjs';
import { parseMetadata } from './series-independent-scope.mjs';
import { valveMembershipSource } from './series-membership-core.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { cached } from './wallachia-prior-replay-inputs.mjs';

const prefix = 'docs/evidence/s3-09-';
const output = prefix + 'series-exposure-review-r6.json';
const parentHash = '2ea7abc6266f55510bfe1b095b0da30022e640413567375aaa9bd3c240f6fbae';
const archives = {
  wallachia: '35f16b78df76f3361000a60d2782ee14adec1d9586627c7f8345ba664f790eae',
  'four-edition': '29f09e80fecc0958cbbeacdac03a6f14e0019fa41a7daa3ad775e6df6cfce5dd',
};
const memberships = {
  'essence-ii': '4ee233748554740e1acc9e6b936ece94b343c661780cee265ba2d34fd1a5c08a',
  'ewc-2025': 'e690abfb643aeb3c0e355a48736599db5ad6378c0d9fafc46ca53e0583b41982',
  'slam-iv': '54ba4d27e46f0eca8ba63e1c1b39914d6bb71ef81cffd99d7e1bd3a4c518f143',
  'slam-v': '370d07d31c01ca414b6f6bfd1a31eb667b895978c339b13e42bee0e2bb137225',
  'ti-2025': '5d1266d6ca7c5bb098fa72aee9ce58653bb786c7d6d1f382bfad32e31f296d04',
  'wallachia-s6': 'b0af9d399c21c745422081d5bd9b6a6b508df944feaf2b77aad5f309ebe8b77a',
};
const sorted = entries => [...entries].sort();

// Series IDs come only from OpenDota. Valve's match IDs can join to that evidence.
export function rememberMembership(index, edition, map, series) {
  const key = id(edition) + '/' + id(map);
  if (series == null || series === '0') return;
  id(series);
  if (index.has(key)) assert.equal(index.get(key),series,'conflicting OpenDota map membership');
  index.set(key,series);
}

export function outcomeIds(edition, maps, index) {
  const mapIds = new Set(maps.map(id)), series = new Set();
  for (const map of mapIds) {
    const native = index.get(edition + '/' + map);
    if (native) series.add(JSON.stringify(['opendota',native]));
  }
  return {mapIds:sorted(mapIds), seriesKeys:sorted(series)};
}

export function qualifierMembership(raw, league, targetMap) {
  assert.equal(String(raw.info.league_id),league);
  assert.deepEqual(raw.node_groups,[], 'qualifier bracket changed, review nodes');
  const maps = new Set(), series = new Set(), matches = [];
  for (const info of raw.series_infos) {
    const sid = id(String(info.series_id));
    assert(!series.has(sid));
    series.add(sid);
    for (const entry of info.match_ids) {
      const map = id(String(entry));
      assert(!maps.has(map), 'duplicate qualifier map membership');
      maps.add(map);
      if (map === targetMap) matches.push(sid);
    }
  }
  return {seriesLists:series.size,listedMaps:maps.size,matchingValveSeries:matches};
}

async function build(capturedAt) {
  const sources = {};
  async function load(file, digest) {
    const path = prefix + file;
    sources[path] = digest;
    return pinned(path,digest);
  }
  const parent = await load('series-exposure-review-r5.json',parentHash);
  const maps = new Set(parent.mapIds), series = new Set(parent.seriesKeys);
  const index = new Map(), projections = [], editions = [];
  const csv = prefix + 'bo3-scope-metadata.csv';
  sources[csv] = '6d8a7e9691e36770fe4f0b137434d3c6d8707ab5243ac82fa3bf18e36ebf8b1f';
  const bytes = await readFile(csv);
  assert.equal(sha(bytes),sources[csv]);
  for (const g of parseMetadata(bytes.toString('utf8'))) {
    for (const m of g.maps) rememberMembership(index,g.league,m,g.id);
  }
  for (const [name,digest] of Object.entries(memberships)) {
    const p = await load(name+'-membership.json.gz',digest);
    const edition = id(new URL(p.valve.url).searchParams.get('league_id'));
    const explorer = new URL(p.maps.url);
    assert.equal(explorer.origin + explorer.pathname,'https://api.opendota.com/api/explorer');
    assert(new RegExp('WHERE m\\.leagueid=' + edition + '\\b').test(explorer.searchParams.get('sql')));
    assert(Date.parse(p.maps.fetchedAt) <= Date.parse(capturedAt));
    for (const r of p.maps.data) {
      assert.deepEqual(Object.keys(r).sort(), ['dire','dire_team_id','match_id','radiant','radiant_team_id','series_id','series_type','start_time']);
      rememberMembership(index,edition,r.match_id,r.series_id);
    }
    projections.push({name,edition,metadataMaps:p.maps.data.length});
  }
  for (const [scope,digest] of Object.entries(archives)) {
    const archive = await load(scope+'-bo3-outcome-sources.json.gz',digest);
    const groups = Map.groupBy(archive.records,r => r.edition);
    assert.equal(groups.size,scope === 'wallachia' ? 3 : 4);
    for (const [edition,records] of groups) {
      assert.deepEqual(records.map(r=>r.provider).sort(),['opendota','valve']);
      for (const r of records) {
        assert.equal(sha(r.content),r.sha256);
        assert(Date.parse(r.fetchedAt) <= Date.parse(capturedAt));
      }
      const od = records.find(r=>r.provider==='opendota'), valve = records.find(r=>r.provider==='valve');
      assert.equal(new URL(od.url).origin,'https://api.opendota.com');
      assert.equal(new URL(valve.url).searchParams.get('league_id'),edition);
      const observed = new Set();
      const rows = JSON.parse(od.content).rows;
      for (const r of rows) {
        assert.equal(r.leagueid,edition);
        assert.equal(typeof r.radiant_win,'boolean');
        observed.add(id(r.match_id));
        rememberMembership(index,edition,r.match_id,r.series_id);
      }
      const bracket = valveMembershipSource(Buffer.from(valve.content),{...valve,file:valve.url},valve.url);
      const valveMaps = new Set();
      for (const node of bracket.rows) for (const m of node.matches) {
        // Retain observed map results even if the series failed other quality gates.
        if (node.teams.includes(m.winner)) valveMaps.add(id(m.id));
      }
      const covered = outcomeIds(edition,[...observed,...valveMaps],index);
      for (const m of covered.mapIds) maps.add(m);
      for (const s of covered.seriesKeys) series.add(s);
      editions.push({edition,openDotaMaps:observed.size,valveWinnerMaps:valveMaps.size,
        distinctOutcomeMaps:covered.mapIds.length,withOpenDotaSeries:covered.mapIds.filter(m=>index.has(edition+'/'+m)).length});
    }
  }
  const qualifierFile = prefix + 'ewc-qualifier-18210.json.gz';
  const compressed = await readFile(qualifierFile);
  const q = gunzipSync(compressed);
  const qualifierHash = sha(q);
  assert.equal(qualifierHash,'a4b8581856e4a59d863fbca904c4ab2d2b8004d8d792f700e7ac35689f3a50fe');
  sources[qualifierFile] = sha(compressed);
  const target = '8319903870', receipt = await cached(target);
  assert.equal(receipt.source.payloadSha256,'70c0e3c44138f30173505a07943cbb163e53b80fdb907e95936c273756989637');
  assert.equal(String(receipt.data.match_id),target);
  assert.equal(receipt.data.series_id,0);
  assert.equal(receipt.data.leagueid,18210);
  assert(maps.has(target));
  const qualifier = {mapId:target,leagueId:'18210',openDotaSeriesId:null,
    url:'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=18210&delay_seconds=0',
    savedAt:'2026-11-21T22:37:30.927Z',payloadSha256:qualifierHash,
    ...qualifierMembership(JSON.parse(q),'18210',target)};
  assert(Date.parse(parent.capturedAt)<=Date.parse(capturedAt) && Date.parse(qualifier.savedAt)<=Date.parse(capturedAt));
  return {format:parent.format,capturedAt,completeGlobalInventory:false,registrationAllowed:false,sources,
    projections,editions,qualifier,added:{maps:maps.size-parent.mapIds.length,openDotaSeries:series.size-parent.seriesKeys.length},
    summary:{maps:maps.size,openDotaSeries:series.size-parent.summary.pandaScoreSeries,pandaScoreSeries:parent.summary.pandaScoreSeries},
    mapIds:sorted(maps),seriesKeys:sorted(series)};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  assert(['capture','verify'].includes(mode));
  const saved = mode === 'verify' ? await readFile(output,'utf8') : null;
  const result = await build(saved ? JSON.parse(saved).capturedAt : new Date().toISOString());
  const bytes = JSON.stringify(result,null,2)+'\n';
  if (saved) assert.equal(saved,bytes);
  else await saveOnce(output,bytes);
  console.log(result.added,result.summary,result.qualifier);
}
