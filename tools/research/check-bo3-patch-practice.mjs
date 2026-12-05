import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {pinned, sha} from './research-inputs.mjs';
import {mapAccounts, practiceAtStart} from './bo3-patch-practice.mjs';
import {wallachiaMaps} from './bo3-patch-practice-wallachia.mjs';
import {archiveRows} from './bo3-practice-archive.mjs';

const [root, mode] = process.argv.slice(2);
assert(root && ['write','verify','capture'].includes(mode));
const catalog = await pinned('.tools/h3-stratz-pilot-patch-receipts-r1.json',
  'af031bdf42a3a8ed1f41d82b57e1ebbc975e07cd2604162aac0c818b352a445b');
const versions = new Map(JSON.parse(catalog.catalog.body).data.constants.gameVersions.map(v => [v.id,v.name]));
const panel = await pinned('docs/evidence/s3-09-bo3-738-map-versions.json',
  '93644ba4c579cd53ec5b530e280b982b207f692f6d0e084132cd131aae68b62b');
const evaluation = await pinned('docs/evidence/s3-09-bo3-738-series-metrics.json',
  'c615780c5cc72063abca981d5a9f72901f3c82b2337f38c9fc5f1a047a981f61');
const selected = new Set(panel.rows.flatMap(s => s.maps.map(m => m.id)));
const archive = await archiveRows(root, row => selected.has(row.match_id));
assert.equal(archive.size, selected.size);
const maps = panel.rows.flatMap(s => s.maps.map(m => {
  const row = archive.get(m.id);
  assert.equal(row.series_id, s.id);
  assert.equal(row.leagueid, s.league);
  assert.equal(row.start_time, m.start);
  assert.equal(row.duration, m.duration);
  assert.equal(versions.get(m.versionId), m.version);
  return {id:m.id, series:s.id, league:s.league, start:m.start, end:m.start + m.duration,
    versionId:m.versionId, slots:row.slots, sourceSha256:m.sourceSha256};
}));
maps.push(...await wallachiaMaps(root, mode === 'capture'));
const bySeries = Map.groupBy(maps, m => m.series);
const februaryForecast = await pinned(join(root,'bo3-738-fixed-panel-pc1.json'),evaluation.forecastSha256);
const comparison = await pinned('.tools/s309-bo3-four-rematch-comparison-r1.json',
  '7b1e8370fce334984753f384b2185493ee2281b6ba7f045e84970deb1ad4f1c4');

const rows = [];
for (const [series, members] of bySeries) {
  const [first] = members.toSorted((a,b) => a.start-b.start);
  const patch = versions.get(first.versionId);
  assert(patch && members.every(m => m.versionId === first.versionId && m.league === first.league));
  const ids = mapAccounts(first);
  let teams = [ids.slice(0,5), ids.slice(5)];
  let probability, teamAWon;
  if (first.league === '18358') {
    const saved = comparison.rows.find(r => r.id === series && r.league === first.league);
    assert(saved && Number(saved.cutoff) / 1e6 === first.start);
    if (teams[1].toSorted().join('/') === saved.keys[0]) teams = [teams[1], teams[0]];
    assert.deepEqual(teams.map(t => t.toSorted().join('/')), saved.keys);
    assert(['A','B'].includes(saved.winner));
    probability = seriesCandidateProbability(saved.control, 3);
    teamAWon = saved.winner === 'A';
  } else {
    const saved = evaluation.rows.find(r => r.series === series);
    const f = februaryForecast.find(r => r.series === series);
    assert.equal(first.id, saved.firstMap);
    assert.deepEqual(teams[0], f.radiantAccounts);
    assert.equal(saved.probability, f.probability);
    ({probability, teamAWon} = saved);
  }
  const [teamA,teamB] = practiceAtStart(first, maps, teams);
  const minimum = Math.min(...[...teamA,...teamB].map(p => p.maps));
  rows.push({series, league:first.league, firstMap:first.id, cutoffUtc:new Date(first.start*1000).toISOString(),
    patch, versionId:first.versionId, teamA, teamB, minimum, probability, teamAWon});
}
assert.equal(rows.length, 77);
assert.equal(maps.length, 187);
for (const m of maps) mapAccounts(m);
function strata(sample) {
  const groups = {zero:sample.filter(r => r.minimum === 0), oneToFour:sample.filter(r => r.minimum >= 1 && r.minimum < 5),
    fivePlus:sample.filter(r => r.minimum >= 5)};
  return Object.fromEntries(Object.entries(groups).map(([name,group]) => {
    const {n,correct,ties,brier,logLoss} = forecastMetrics(group);
    return [name,{n,correct,ties,brier,logLoss}];
  }));
}
const result = {scope:'retrospective_development', unit:'series', coverage:'observed_lower_bound_selected_187_pro_maps',
  patchSource:'STRATZ gameVersionId; 179 and 180 lack letter subversions in the pinned catalogue',
  strataByMinimumPlayerMaps:'0, 1..4, >=5', summary:strata(rows),
  byPatch:Object.fromEntries([...Map.groupBy(rows,r => r.patch)].map(([key,group])=>[key,strata(group)])),
  byLeague:Object.fromEntries([...Map.groupBy(rows,r => r.league)].map(([key,group])=>[key,strata(group)])),
  maps:maps.map(({id,series,versionId,sourceSha256})=>({id,series,versionId,sourceSha256})), rows};
const bytes = JSON.stringify(result,null,2)+'\n';
const file = 'docs/evidence/s3-09-bo3-patch-practice.json';
if (mode === 'verify') assert.equal(await readFile(file,'utf8'), bytes);
else await writeFile(file, bytes, {flag:'wx'});
console.log(JSON.stringify(result.byPatch), sha(bytes));
