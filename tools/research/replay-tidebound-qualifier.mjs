// Replay the reviewed BLAST Slam IX China sample from the private registry.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const reportBytes = await readFile(process.argv[2]);
assert.equal(createHash('sha256').update(reportBytes).digest('hex'),
  'a013b58123911afa093c6ea16b91de7cde524b056c2e3aaab12eb89a652f4d4e', 'Unexpected evidence revision');
const report = JSON.parse(reportBytes);
const catalogue = JSON.parse(await readFile(new URL('../../packages/db/src/reviewed-qualifiers.json', import.meta.url)));
const stage = catalogue.find(row => row.revision === createHash('sha256').update(reportBytes).digest('hex'));
assert.equal(stage.externalLeagueId, report.league.leagueid);
assert.equal(stage.reviewedAt, report.checkedAt);
assert.deepEqual(stage.maps.map(row => row.matchId).sort(), report.nativeMaps.map(row => row.id).sort());
assert.equal(report.league.leagueid, '20389');
assert.equal(report.league.tier, 'excluded');
assert.equal(report.pandaSeries.tournamentId, 22217);
assert.equal(report.pandaSeries.status, 'finished');

const organization = report.target.nativeTeamId;
const currentFive = new Set(report.target.accounts);
assert.equal(currentFive.size, 5);
const seen = new Set();
const series = new Set();
const overlaps = [];
let wins = 0;
for (const map of report.nativeMaps) {
  assert(!seen.has(map.id));
  seen.add(map.id);
  const native = report.stratzTeam.matches.find(row => String(row.id) === map.id);
  assert(native);
  for (const key of ['mapId', 'league', 'time', 'duration', 'outcome', 'side', 'organization', 'players', 'completed']) {
    assert.equal(map.openDota.comparisons[key], true, key);
  }
  assert.equal(String(native.leagueId), report.league.leagueid);
  assert(native.startDateTime >= report.coverage.window.startDateTime);
  assert(native.endDateTime * 1000 < Date.parse(report.coverage.cutoffAt));
  assert.equal(new Set(map.accountSet).size, 5);
  const radiant = String(native.radiantTeamId) === organization;
  assert.equal(String(native.direTeamId) === organization, !radiant);
  assert.equal(map.side, radiant ? 'radiant' : 'dire');
  const entry = stage.maps.find(row => row.matchId === map.id);
  assert.deepEqual(entry, {matchId:map.id,startedAt:map.startedAt,endedAt:map.endedAt,
    fetchedAt:map.openDota.source.fetchedAt,radiantWon:native.didRadiantWin,
    radiant:{teamId:String(native.radiantTeamId),accounts:radiant ? map.accountSet : map.openDota.opposingAccounts},
    dire:{teamId:String(native.direTeamId),accounts:radiant ? map.openDota.opposingAccounts : map.accountSet}});
  if (native.didRadiantWin === radiant) wins++;
  overlaps.push(map.accountSet.filter(id => currentFive.has(id)).length);
  series.add(String(native.seriesId));
}
assert.deepEqual([...seen].sort(), ['9048685760', '9048758065', '9048812069']);
assert.deepEqual(overlaps, [4, 4, 4]);
assert.equal(wins, 1);
assert.deepEqual([...series].sort(), ['1155632', '1155683']);
console.log(JSON.stringify({organization, maps: seen.size, wins, losses: seen.size - wins,
  overlapPerMap: overlaps, exactFiveMaps: overlaps.filter(n => n === 5).length, nativeSeriesIds: [...series]}));
