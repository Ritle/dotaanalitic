import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { forecastMetrics } from '../../packages/analytics/dist/forecast-metrics.js';
import { sha } from './bo3-gap-source.mjs';
import { pinned, saveOnce } from './bo3-history-queue-details.mjs';
import { orientations } from './bo3-queue-calibration.mjs';
import { verifiedSlots } from './bo3-summer-screen.mjs';

const prefix = 'docs/evidence/s3-09-';
const qualityHash = '98d000236d80d2ad5cced1529da03a2431a8c66ec6b930f54f8280b376e33357';
const registrations = {
  wallachia: 'eb5b489664890ac9d5d80efc81963394b05183c4ee5997d95d39e9a4b4ca6a3c',
  'four-edition': '040a8de57c9fb4b5a7c0de5c208af4c18b358bf822cf33f4221ded6f171e4bbe',
};
function index(rows, key) {
  const result = new Map(rows.map(r => [r[key], r]));
  assert.equal(result.size, rows.length);
  return result;
}
async function captures(reg, slug) {
  const path = prefix + slug + '.json.gz', rows = await pinned(path, reg.sources[path]);
  return new Map(rows.map(r => {
    assert.equal(sha(r.content), r.sha256);
    return [r.path, JSON.parse(r.content)];
  }));
}
async function evidence(scope, reg) {
  if (scope === 'wallachia') {
    const archive = await captures(reg, 'wallachia-series-registers');
    const graph = archive.get('.tools/s309-wallachia-series-graph.json');
    const inputs = await captures(reg, 'wallachia-public-inputs');
    return graph.snapshots.map(s => {
      const slots = inputs.get('.tools/s309-wallachia-opendota-' + s.edition + '.json').rows;
      return { edition: s.edition, nodes: index(s.graph.filter(n => n.type === 2 && n.started && n.completed), 'seriesId'),
        maps: index(graph.opendota.rows.filter(m => m.leagueid === s.edition), 'match_id'),
        lineup: first => slots.filter(r => r.map === first.match_id && r.seriesId === first.series_id && r.start === first.start_time)
          .map(r => [r.slot, r.account]).sort((a,b) => a[0]-b[0]) };
    });
  }
  const path = prefix + 'four-edition-first-lineups.json';
  const lineups = index((await pinned(path, reg.sources[path])).rows, 'match_id');
  const editions = [];
  for (const [edition, slug] of Object.entries({'18375':'ewc-2025','18324':'ti-2025','17419':'slam-iv','18920':'wallachia-s6'})) {
    const path = prefix + slug + '-membership.json.gz', data = await pinned(path, reg.sources[path]);
    editions.push({ edition, nodes: index(data.valve.data.nodes.filter(n => n.maps.length), 'series'),
      maps: index(data.maps.data, 'match_id'), lineup: first => lineups.get(first.match_id).slots });
  }
  return editions;
}
function ascending(a, b) {
  assert(typeof a === 'string' && /^[1-9]\d*$/.test(a) && typeof b === 'string' && /^[1-9]\d*$/.test(b) && a !== b);
  return BigInt(a) < BigInt(b);
}
export function verifyLineup(r, first, slots) {
  const s = r.scenario;
  assert.equal(first.match_id, s.targetMatchId);
  assert.equal(BigInt(first.start_time)*1000000n, BigInt(s.cutoffAtUs));
  assert.deepEqual([first.radiant_team_id, first.dire_team_id].sort(), [r.teamAId, r.teamBId].sort());
  assert(verifiedSlots(slots));
  const accounts = slots.map(p => p[1]);
  const sides = first.radiant_team_id === r.teamAId ? [s.teamA,s.teamB] : [s.teamB,s.teamA];
  assert.deepEqual(sides.flat().map(p => p.accountId), accounts);
}
export function orderByProvider(row) {
  const swapped = !ascending(row.teamAId, row.teamBId);
  const {teamAId,teamBId,teamAWon,before,after} = row;
  assert(typeof teamAWon === 'boolean' && [before,after].every(p => Number.isFinite(p) && p >= 0 && p <= 1));
  return { seriesId:row.seriesId, edition:row.edition, swapped, teamAId:swapped?teamBId:teamAId, teamBId:swapped?teamAId:teamBId,
    before:swapped?1-before:before, after:swapped?1-after:after, teamAWon:swapped?!teamAWon:teamAWon };
}
function favorite(r, key) {
  return r[key] === 0.5 ? null : r[key] > 0.5 ? r.teamAId : r.teamBId;
}
function summarize(original, normalized) {
  const stats = {};
  for (const key of ['before','after']) {
    const a = orientations(original,key), b = orientations(normalized,key);
    const metrics = rows => forecastMetrics(rows.map(r => ({ probability:r[key], teamAWon:r.teamAWon })));
    const prior = metrics(original), next = metrics(normalized);
    for (const k of ['n','ties','correct','brier','logLoss']) assert(Math.abs(prior[k]-next[k]) < 1e-12);
    assert(Math.abs(a.favorite.ece-b.favorite.ece) < 1e-12);
    stats[key] = {registered:a, providerOrder:b, correct:next.correct, brier:next.brier, logLoss:next.logLoss};
  }
  return {n:original.length, swapped:normalized.filter(r=>r.swapped).length, ...stats};
}
async function build() {
  const quality = await pinned(prefix+'bo3-queue-quality.json',qualityHash);
  const scored = index(quality.rows,'seriesId'), excluded = index(quality.excluded,'seriesId');
  const rows = [], scopes = {}, seen = new Set();
  for (const [scope,hash] of Object.entries(registrations)) {
    const reg = await pinned(prefix+scope+'-bo3-registration.json',hash);
    const editions = index(await evidence(scope,reg),'edition');
    const directory = scope === 'wallachia' ? null : index(reg.teamRegistry.teams,'providerId');
    const normalized = [], original = [];
    for (const r of reg.rows) {
      assert(!seen.has(r.seriesId)); seen.add(r.seriesId);
      if (!r.included) { assert.equal(excluded.get(r.seriesId).status,'no_registered_scenario'); continue; }
      const e = editions.get(r.edition), node = e.nodes.get(r.seriesId);
      const mapIds = directory ? node.maps : node.games.map(g=>g.id);
      assert.deepEqual(mapIds.toSorted(),r.mapIds.toSorted());
      const maps = mapIds.map(id=>e.maps.get(id)).sort((a,b)=>a.start_time-b.start_time);
      for (const m of maps) {
        assert.equal(m.series_id,r.seriesId);
        assert.deepEqual([m.radiant_team_id,m.dire_team_id].sort(),[r.teamAId,r.teamBId].sort());
      }
      if (directory) {
        assert.equal(node.id,r.nodeId);
        assert.equal(directory.get(r.teamAId).canonicalId,r.teamACanonicalId);
        assert.equal(directory.get(r.teamBId).canonicalId,r.teamBCanonicalId);
        assert(ascending(r.teamACanonicalId,r.teamBCanonicalId));
      } else {
        assert.deepEqual(node.teams.map(String).sort(),[r.teamAId,r.teamBId].sort());
        assert(ascending(r.teamAId,r.teamBId));
      }
      verifyLineup(r,maps[0],e.lineup(maps[0]));
      const old = scored.get(r.seriesId);
      if (!old) { assert(['insufficient_history','identity_unavailable'].includes(excluded.get(r.seriesId).status)); continue; }
      for (const k of ['edition','teamAId','teamBId']) assert.equal(r[k],old[k]);
      assert.equal(old.cutoffAtUs,r.scenario.cutoffAtUs);
      const n = orderByProvider(old);
      for (const key of ['before','after']) assert.equal(favorite(n,key),favorite(old,key));
      assert.equal(n.teamAWon?n.teamAId:n.teamBId,old.teamAWon?old.teamAId:old.teamBId);
      original.push(old); normalized.push(n);
      rows.push({...n,scope,firstMapId:maps[0].match_id,registeredTeamA:r.teamAId,registeredTeamB:r.teamBId});
    }
    scopes[scope] = {rule:directory?'lower_local_canonical_team_id':'lower_opendota_team_id',
      checkedLineups:reg.rows.filter(r=>r.included).length, ...summarize(original,normalized)};
  }
  assert.equal(seen.size,quality.denominator);
  assert.deepEqual(rows.map(r=>r.seriesId).sort(),[...scored.keys()].sort());
  return {format:'bo3-queue-orientation-v1',developmentOnly:true,activated:false,qualityHash,registrations,
    codeSha256:sha(await readFile(new URL(import.meta.url))),denominator:quality.denominator,scopes,
    pooled:summarize(quality.rows,rows),rows};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const mode=process.argv[2]; assert(['build','verify'].includes(mode));
  const r=await build(), bytes=JSON.stringify(r,null,2)+'\n', file=prefix+'bo3-queue-orientation.json';
  if(mode==='build') await saveOnce(file,bytes);
  else assert.equal(await readFile(file,'utf8'),bytes);
  console.log(mode,r.pooled.n,r.pooled.swapped,sha(bytes));
}
