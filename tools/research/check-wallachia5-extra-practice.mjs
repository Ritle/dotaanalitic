import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {mapAccounts, practiceAtStart} from './bo3-patch-practice.mjs';
import {patchReceipt, wallachiaMaps} from './bo3-patch-practice-wallachia.mjs';
import {pinned, sha} from './research-inputs.mjs';

const [root, mode] = process.argv.slice(2);
assert(root && ['capture', 'verify'].includes(mode));
const editions = await readFile('docs/evidence/s3-09-wallachia-series-registers.json.gz');
assert.equal(sha(editions), '9a438091827ef04003face2cc5d4fa0119998b410bf10ea6dc6ec8ae8515c0d0');
const graph = JSON.parse(JSON.parse(gunzipSync(editions)).find(file => file.path.endsWith('series-graph.json')).content);
const edition = graph.snapshots.find(snapshot => snapshot.edition === '18358');
const panel = await pinned('docs/evidence/s3-09-bo3-patch-practice.json',
  'bff8faf08b5d8223227e982a8d83436bddd112f6076a1c7241768b8f79a78e94');
const publication = await pinned('docs/evidence/s3-09-bo3-wallachia-publication-practice.json',
  'f8058fa4969c231fe851b3bb711ef0a12e337bf5f7684fe8af025a6664497937');
const split = Date.parse(publication.publishedUtc) / 1000;
const targets = panel.rows.filter(row => row.league === edition.edition);
const before = await wallachiaMaps(root);
const knownIds = new Set(before.map(map => map.id));
assert.equal(targets.length, 38);
assert(edition.series.flatMap(series => series.match_ids).filter(id => knownIds.has(id)).length === knownIds.size);
const lastCutoff = Math.max(...targets.map(row => Date.parse(row.cutoffUtc) / 1000));
const candidates = edition.series.filter(series => series.start_time < lastCutoff)
  .flatMap(series => series.match_ids.map(id => ({id, series})))
  .filter(({id}) => !knownIds.has(id));
assert.equal(candidates.length, 20);
assert.equal(new Set(candidates.map(({id}) => id)).size, candidates.length);

const directory = join(root, 'wallachia-5-extra-practice');
if (mode === 'capture') await mkdir(directory, {recursive:true});
const extra = [], excluded = [];
for (let offset = 0; offset < candidates.length; offset += 4) {
  const batch = candidates.slice(offset, offset + 4);
  const fields = batch.map(({id}) => {
    assert(/^[1-9]\d*$/.test(id));
    return 'm' + id + ': match(id:' + id + ') { id seriesId leagueId startDateTime durationSeconds gameVersionId radiantTeamId direTeamId players { playerSlot steamAccountId isRadiant } }';
  });
  const receipt = await patchReceipt(directory, 'query WallachiaExtraPractice { ' + fields.join(' ') + ' }', mode === 'capture');
  const {data} = JSON.parse(receipt.body);
  for (const {id, series} of batch) {
    const source = data['m' + id];
    if (!source) {
      excluded.push({id, reason:'missing_stratz_match', sourceSha256:receipt.sha256});
      continue;
    }
    assert.equal(String(source.id), id);
    assert.equal(String(source.seriesId), String(series.series_id));
    assert.equal(String(source.leagueId), edition.edition);
    assert.deepEqual([source.radiantTeamId, source.direTeamId].map(String).sort(),
      [series.team_id_1, series.team_id_2].map(String).sort());
    const start = source.startDateTime, duration = source.durationSeconds;
    assert(Number.isSafeInteger(start) && Number.isSafeInteger(duration) && duration > 0);
    assert(Number.isInteger(source.gameVersionId));
    assert(source.players.every(player => player.isRadiant === (player.playerSlot < 128)));
    const map = {id, series:String(series.series_id), start, end:start + duration, versionId:source.gameVersionId,
      slots:source.players.map(player => [player.playerSlot, String(player.steamAccountId)]), sourceSha256:receipt.sha256};
    mapAccounts(map);
    extra.push(map);
  }
}
const after = [...before, ...extra];
const period = map => map.end < split ? 'before' : map.start > split ? 'after' : 'boundary';
const rows = targets.map(row => {
  const first = before.find(map => map.id === row.firstMap);
  const teams = [row.teamA,row.teamB].map(team => team.map(player => player.accountId));
  const earlier = publication.rows.find(item => item.series === row.series);
  const minimum = sides => Math.min(...sides.flat().map(player => player.maps));
  const allVersion = practiceAtStart(first, after, teams);
  const inPeriod = practiceAtStart(first, after.filter(map => period(map) === period(first)), teams);
  assert.equal(first.start * 1000, Date.parse(row.cutoffUtc));
  assert.equal(minimum(practiceAtStart(first, before, teams)), row.minimum);
  assert.equal(minimum(practiceAtStart(first, before.filter(map => period(map) === period(first)), teams)), earlier.minimum);
  return {series:row.series, firstMap:first.id, period:period(first), probability:row.probability, teamAWon:row.teamAWon,
    previousMinimum:row.minimum, versionMinimum:minimum(allVersion), previousPeriodMinimum:earlier.minimum,
    periodMinimum:minimum(inPeriod), allVersion, inPeriod};
});
function summarize(sample, key) {
  return [[0,0],[1,4],[5,Infinity]].map(([low,high]) => {
    const {n,correct,brier,logLoss} = forecastMetrics(sample.filter(row => row[key] >= low && row[key] <= high));
    return {n,correct,brier,logLoss};
  });
}
const summary = Object.fromEntries([
  ['all', rows], ['before', rows.filter(row => row.period === 'before')], ['after', rows.filter(row => row.period === 'after')],
].map(([group,sample]) => [group, Object.fromEntries(
  ['previousMinimum','versionMinimum','previousPeriodMinimum','periodMinimum'].map(key => [key, summarize(sample,key)]))]));
const bytes = JSON.stringify({scope:'retrospective_38_wallachia_5_bo3', exactMapSubversionVerified:false,
  strata:'0, 1..4, >=5', publishedUtc:publication.publishedUtc, extra, excluded, summary, rows}, null, 2) + '\n';
const output = 'docs/evidence/s3-09-bo3-wallachia-extra-practice.json';
if (mode === 'verify') assert.equal(await readFile(output,'utf8'), bytes);
else await writeFile(output,bytes,{flag:'wx'});
console.log({captured:extra.length, excluded, versions:[...new Set(extra.map(m => m.versionId))], sha256:sha(bytes)});
