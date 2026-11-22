import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {pinned, saveOnce} from './bo3-history-queue-details.mjs';
import {id, sha} from './exposure-ledger-core.mjs';

const base = 'docs/evidence/s3-09-';
const bundle = base + 'residual-valve-metadata.json.gz';
const bundleHash = 'b1bd85b7d3e3ae9c449387edd20ae74e04ae93444933298e96ca8fec61b8b719';
const planPath = 'tools/research/bo3-direct-esl-registration-plan-r10.json';
const sameMembers = (a, b) => a.length === b.length && new Set(a).size === a.length &&
  new Set(b).size === b.length && a.every(m => b.includes(m));

// Project only membership. Preserve every intersecting entry, including entries sharing a sibling.
export function projectValve(raw, targets) {
  const series = raw.series_infos.map(s => ({series: id(String(s.series_id)), maps: s.match_ids.map(String)}));
  const nodes = [];
  function visit(g) {
    for (const n of g.nodes) nodes.push({node: id(String(n.node_id)), series: String(n.series_id ?? 0),
      maps: (n.matches ?? []).map(m => String(m.match_id))});
    g.node_groups.forEach(visit);
  }
  raw.node_groups.forEach(visit);
  const touched = new Set(targets);
  for (const group of [...series, ...nodes]) {
    if (group.maps.some(m => targets.has(m))) for (const m of group.maps) touched.add(m);
  }
  const includesMap = g => g.maps.some(m => touched.has(m));
  return {series: series.filter(includesMap), nodes: nodes.filter(includesMap)};
}

export function checkMembership(map, league, sources, rows) {
  const hits = sources.filter(s => [...s.series, ...s.nodes].some(g => g.maps.includes(map)));
  if (!hits.length) return {map, status: 'not_in_reviewed_valve_data'};
  const [source] = hits;
  const groups = source.series.filter(g => g.maps.includes(map));
  if (hits.length !== 1 || groups.length !== 1 || (league && source.league !== league)) return {map, status: 'conflict'};
  const [group] = groups;
  const member = g => g.maps.some(m => group.maps.includes(m));
  const nodes = source.nodes.filter(member);
  if (source.series.filter(member).length !== 1 || nodes.length > 1 || new Set(group.maps).size !== group.maps.length ||
      nodes.some(n => n.series !== group.series || !sameMembers(n.maps, group.maps))) return {map, status: 'conflict'};
  const evidence = {map, league: source.league, valveSeries: group.series, node: nodes[0]?.node ?? null};
  const siblings = group.maps.filter(m => m !== map);
  if (!siblings.length) return {...evidence, status: 'valve_only'};
  const members = rows.filter(r => r.series === group.series);
  if (rows.some(r => group.maps.includes(r.map) && (r.league !== source.league ||
        (r.series && r.series !== '0' && r.series !== group.series))) ||
      members.some(r => r.league !== source.league || !group.maps.includes(r.map))) return {...evidence, status: 'conflict'};
  if (!siblings.every(m => members.some(r => r.map === m))) return {...evidence, status: 'valve_only'};
  return {...evidence, status: 'confirmed', openDotaSeries: group.series, siblings};
}

async function review(mode) {
  assert(['capture', 'verify', 'verify-archives'].includes(mode));
  const plan = await pinned(planPath, '7961cb0cff8575ace788a6ab4f2fc9f4d8092f6515b4e54426fd9a410d65793b');
  const ref = plan.exposure.inventory;
  const ledger = await pinned(ref.path, ref.sha256);
  const previous = base + 'archive-map-native-links.json';
  const prior = await pinned(previous, ledger.sources[previous]);
  const original = await pinned(prior.pages.path, prior.pages.sha256);
  const leagues = new Map(original.flatMap(p => JSON.parse(p.body).rows.map(r => [r.map, r.league])));
  const targets = new Set([...prior.unknownSeries, ...prior.missingMap, ...prior.unknownLeague]);
  assert.equal(targets.size, 138);
  const {valve, openDota, replayed} = await pinned(bundle, bundleHash);
  assert.equal(new Set(valve.map(v => v.league)).size, valve.length);
  for (const source of valve) {
    assert.equal(source.url, 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=' + id(source.league) + '&delay_seconds=0');
    if (source.receiptFile) assert.equal(sha(await readFile(source.receiptFile)), source.receiptFileSha256);
    if (mode !== 'verify') {
      let raw = await readFile(source.file);
      if (source.file.endsWith('.gz')) raw = gunzipSync(raw);
      if (source.contentField) raw = Buffer.from(JSON.parse(raw)[source.contentField]);
      assert.equal(sha(raw), source.sourceSha256);
      const data = JSON.parse(raw);
      assert.equal(String(data.info.league_id), source.league);
      assert.deepEqual(projectValve(data, targets), {series: source.series, nodes: source.nodes});
    }
  }
  for (const r of replayed) {
    assert.equal(r.expected, r.digest);
    assert(valve.some(s => s.league === r.league && s.sourceSha256 === r.digest && s.url === r.url));
  }
  const maps = [...new Set(valve.flatMap(v => [...v.series,...v.nodes].flatMap(g => g.maps.map(id))))].sort().join(',');
  const url = new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql', 'WITH picked AS (SELECT series_id FROM matches WHERE match_id IN (' + maps +
    ') AND series_id>0) SELECT match_id::text AS map,leagueid::text AS league,series_id::text AS series,count(*) OVER ()::int AS total FROM matches WHERE match_id IN (' +
    maps + ') OR series_id IN (SELECT series_id FROM picked) ORDER BY match_id LIMIT 2000');
  assert.equal(openDota.url, url.href);
  assert.equal(sha(openDota.body), openDota.sha256);
  const {err, rows} = JSON.parse(openDota.body);
  assert.equal(err, null);
  assert(rows.length > 0 && rows.every(r => r.total === rows.length));
  assert.equal(new Set(rows.map(r => id(r.map))).size, rows.length);
  const links = [...targets].sort().map(m => checkMembership(m, leagues.get(m), valve, rows));
  const confirmed = links.filter(l => l.status === 'confirmed');
  const knownSeries = new Set(ledger.seriesKeys), knownMaps = new Set(ledger.mapIds);
  for (const m of targets) assert(knownMaps.has(m));
  for (const l of confirmed) {
    assert(knownSeries.has(JSON.stringify(['opendota', l.openDotaSeries])));
    assert(l.siblings.every(m => knownMaps.has(m)));
  }
  const result = {format:'bo3-residual-valve-review-v1', asOf:openDota.fetchedAt, inventory:ref,
    metadata:{path:bundle,sha256:bundleHash}, reviewedLeagues:valve.length,
    targetCount:targets.size, summary:Object.fromEntries(['confirmed','valve_only','not_in_reviewed_valve_data','conflict']
      .map(status => [status,links.filter(l => l.status === status).length])), addedSeries:0, links, registrationAllowed:false};
  const output = base + 'residual-valve-review.json', bytes = JSON.stringify(result,null,2) + '\n';
  if (mode === 'capture') await saveOnce(output,bytes);
  assert.equal(sha(await readFile(output)),sha(bytes));
  console.log(result.summary);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await review(process.argv[2] ?? 'verify');
