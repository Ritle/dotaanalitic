import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {compareQualifierGrid} from '../../apps/api/dist/modules/upcoming/qualifier-bracket-check.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = await readFile(process.argv[2]);
const revision = sha(bytes);
assert.equal(revision, '6fee12bb140951153d2f36ee9a3ecde432ae52dc481b294ff36d48a29ba66bc3');
const packet = JSON.parse(bytes);
assert.equal(packet.format, 'dl30-regional-qualifiers-v1');
assert.equal(sha(packet.openDota.rawBody), packet.openDota.source.payloadSha256);
assert.equal(sha(packet.directory.raw), packet.directory.sha256);
const league = '20359';
const maps = JSON.parse(packet.openDota.rawBody);
assert(maps.every(m => String(m.leagueid) === league && Number.isSafeInteger(m.match_id)));
const byId = new Map(maps.map(m => [String(m.match_id), m]));
assert.equal(byId.size, maps.length);
const teams = JSON.parse(packet.directory.raw).filter(t => t.team_id && t.name);
const names = new Map(teams.map(t => [String(t.team_id), t.name]));
assert.equal(names.size, teams.length);
const series = packet.valve.series;
const valveIds = series.flatMap(s => s.match_ids ?? []);
assert.equal(new Set(valveIds).size, valveIds.length);
assert.equal(new Set(series.map(s => s.series_id)).size, series.length);
const assignments = new Map();
const inWindow = (seconds, t) => seconds * 1000 >= Date.parse(t.begin_at) && seconds * 1000 < Date.parse(t.end_at);
function samePair(native, map) {
  const ids = [native.team_id_1, native.team_id_2];
  return ids.every(Boolean) && ids[0] !== ids[1] &&
    ids.includes(String(map.radiant_team_id)) && ids.includes(String(map.dire_team_id)) &&
    map.radiant_team_id !== map.dire_team_id;
}

const regions = packet.stages.map(stage => {
  const meetings = packet.meetings[stage.id].data;
  assert(meetings.every(m => m.tournament_id === String(stage.id)));
  const played = meetings.filter(m => m.status === 'finished' && !m.forfeit);
  const windowRows = series.filter(s => inWindow(s.start_time, stage));
  const result = compareQualifierGrid(league, meetings, windowRows, names);
  assert.equal(result.status, 'compared');
  const unresolved = new Set(result.issues.flatMap(issue => issue.seriesIds));
  const matchedRows = windowRows.filter(s => !unresolved.has(s.series_id));
  assert.equal(matchedRows.flatMap(s => s.match_ids).length, result.maps);
  const verified = [];
  for (const row of matchedRows) {
    for (const id of row.match_ids) {
      const map = byId.get(id);
      if (!map || !samePair(row, map) || String(map.series_id) !== row.series_id || !inWindow(map.start_time, stage)) continue;
      assert(!assignments.has(id), 'Same map attributed to multiple stages');
      assignments.set(id, stage.id);
      verified.push(id);
    }
  }
  return {stageId:stage.id, edition:stage.edition, from:stage.begin_at, until:stage.end_at,
    playedMeetings:played.length, playedMaps:played.flatMap(m => m.games.filter(g => g.status === 'finished' && !g.forfeit)).length,
    matchedMeetings:result.matched, matchedValveMaps:result.maps, verifiedMaps:verified,
    windowMaps:maps.filter(m => inWindow(m.start_time, stage)).length};
});
for (const stage of packet.stages) {
  const region = regions.find(r => r.stageId === stage.id);
  const foreign = maps.filter(m => inWindow(m.start_time, stage) && assignments.has(String(m.match_id)) &&
    assignments.get(String(m.match_id)) !== stage.id);
  region.otherRegionMaps = foreign.length;
  region.otherRegionExample = foreign.length ? {mapId:String(foreign[0].match_id),
    actualStage:assignments.get(String(foreign[0].match_id))} : null;
  assert(region.otherRegionMaps > 0);
}
// Pin the real-source regression. Changes in the product matcher require reviewing map assignments.
assert.deepEqual(regions.map(r => [r.stageId, r.playedMeetings, r.playedMaps, r.matchedMeetings,
  r.verifiedMaps.length, r.windowMaps, r.otherRegionMaps]), [
  [22193, 13, 32, 7, 17, 103, 30],
  [22180, 14, 33, 8, 18, 76, 27],
  [22179, 12, 28, 11, 26, 65, 15],
  [22178, 14, 35, 5, 11, 105, 39],
  [22177, 14, 35, 6, 14, 112, 42],
]);
assert.equal(assignments.get('9045856713'), 22179);
const attributedIds = regions.map(r => [r.stageId, [...r.verifiedMaps].sort()]);
assert.equal(sha(JSON.stringify(attributedIds)), '2c7bdae15513442bcd066e52235210bdc3dd6352fde1cd41d89f67bd3204e04a');
console.log(JSON.stringify({revision, league, openDotaMaps:maps.length, valveMaps:valveIds.length, regions}, null, 2));
