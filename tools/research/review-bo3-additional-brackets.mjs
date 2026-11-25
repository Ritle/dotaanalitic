import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {SERIES_RELEASE_SCOPE} from './series-release-scope.mjs';

// Main stages from the edition catalogue. Any unexpected stage requires another review.
const editions = [
  {edition:'9832', leagueId:'18660', stages:[17934,17935], priorScoreScopeUnknown:false},
  {edition:'10576', leagueId:'19656', stages:[20908,20911,20912,20913], priorScoreScopeUnknown:true},
  {edition:'9758', leagueId:'18666', stages:[17732,17733,17734], priorScoreScopeUnknown:true},
  {edition:'9838', leagueId:'18955', stages:[17946,17947,17948], priorScoreScopeUnknown:true}
];
const cutoff = Date.parse(SERIES_RELEASE_SCOPE.completedBefore);
const mapStart = map => Number(map.start_time) * 1000;
const mapEnd = map => mapStart(map) + map.duration * 1000;

function intervalCandidates(games, groups) {
  const candidates = [];
  for (const [id, maps] of groups) {
    if (maps.length !== games.length) continue;
    const fits = maps.every((map, i) => {
      const game = games[i];
      return map.series_type === 1 && Number.isFinite(mapStart(map)) && mapStart(map) > 0 &&
        Number.isSafeInteger(map.duration) && map.duration > 0 && mapEnd(map) < cutoff &&
        (i === 0 || mapEnd(maps[i-1]) <= mapStart(map)) &&
        mapStart(map) < Date.parse(game.endAt) && mapEnd(map) > Date.parse(game.beginAt) &&
        (game.nativeId === null || String(game.nativeId) === map.match_id);
    });
    if (fits) candidates.push(id);
  }
  return candidates;
}

export function reviewEdition(source, policy, rows, frozen, inventory) {
  assert.equal(source.edition, policy.edition);
  assert.equal(source.leagueId, policy.leagueId);
  assert.equal(frozen.leagueId, policy.leagueId);
  for (const page of [source.stages, source.meetings]) {
    assert.equal(page.total, page.rows.length, 'Incomplete provider page');
    assert.equal(new Set(page.rows.map(row => row.id)).size, page.total, 'Duplicate provider ID');
  }
  assert.deepEqual(source.stages.rows.map(s => s.id).sort(), [...policy.stages].sort(), 'Stage scope changed');
  const groups = new Map();
  const seenMaps = new Set();
  for (const map of rows.filter(r => String(r.leagueid) === policy.leagueId)) {
    assert(!seenMaps.has(map.match_id), 'Duplicate OpenDota map');
    seenMaps.add(map.match_id);
    if (!map.series_id || map.series_id === '0') continue;
    if (!groups.has(map.series_id)) groups.set(map.series_id, []);
    groups.get(map.series_id).push(map);
  }
  for (const maps of groups.values()) maps.sort((a,b) => mapStart(a) - mapStart(b));

  const stageCounts = source.stages.rows.map(s => ({...s, listed:0, canceled:0, otherFormat:0,
    unfinishedOrLate:0, finishedBo3:0, technicalBo3:0}));
  const listed = [];
  const claims = new Map();
  for (const meeting of source.meetings.rows) {
    const stage = stageCounts.find(s => s.id === meeting.stage);
    assert(stage, 'Unknown stage');
    stage.listed++;
    if (meeting.status === 'canceled') { stage.canceled++; continue; }
    assert(Number.isSafeInteger(meeting.format) && meeting.format >= 1, 'Unknown meeting format');
    if (meeting.format !== 3) { stage.otherFormat++; continue; }
    const begin = Date.parse(meeting.beginAt), end = Date.parse(meeting.endAt);
    if (meeting.status !== 'finished' || !(begin < end && end < cutoff)) { stage.unfinishedOrLate++; continue; }
    stage.finishedBo3++;
    const item = {meetingId:String(meeting.id), stage:meeting.stage, status:'game_metadata_unverified', candidates:[]};
    listed.push(item);
    const games = meeting.games.filter(g => g.status === 'finished').sort((a,b) => a.position - b.position);
    if (meeting.forfeit === true || games.some(g => g.forfeit === true)) {
      stage.technicalBo3++; item.status = 'technical'; continue;
    }
    if (meeting.forfeit !== false || games.length < 2 || games.length > 3 ||
      meeting.games.some(g => !['finished','not_started'].includes(g.status)) ||
      new Set(meeting.games.map(g => g.position)).size !== meeting.games.length ||
      !games.every((g,i) => g.position === i+1 && g.forfeit === false &&
        Date.parse(g.beginAt) < Date.parse(g.endAt) && Date.parse(g.endAt) < cutoff &&
        Date.parse(g.beginAt) < end && Date.parse(g.endAt) > begin &&
        (i === 0 || Date.parse(games[i-1].endAt) <= Date.parse(g.beginAt)))) continue;
    item.candidates = intervalCandidates(games, groups);
    for (const id of item.candidates) claims.set(id, (claims.get(id) ?? 0) + 1);
    item.status = 'time_unresolved';
  }
  for (const item of listed) {
    if (inventory.pandaScoreMeetingIds.includes(item.meetingId)) {
      item.status = 'previously_seen';
      continue;
    }
    if (item.candidates.length !== 1) continue;
    const [id] = item.candidates;
    if (claims.get(id) !== 1) continue;
    const exposed = inventory.openDotaSeriesIds.includes(id) || groups.get(id).some(m => inventory.mapIds.includes(m.match_id));
    if (exposed) item.status = 'previously_seen';
    else if (!frozen.candidateSeriesIds.includes(id)) item.status = 'outside_frozen_candidates';
    else item.status = policy.priorScoreScopeUnknown ? 'prior_score_scope_unknown' : 'requires_identity_evidence';
  }
  const counts = {};
  for (const item of listed) counts[item.status] = (counts[item.status] ?? 0) + 1;
  return {name:source.name, edition:source.edition, leagueId:source.leagueId, stages:stageCounts,
    finishedBo3:listed.length, seenMeetingIds:source.meetings.rows.filter(m =>
      inventory.pandaScoreMeetingIds.includes(String(m.id))).length, counts, meetings:listed};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, output] = process.argv.slice(2);
  assert(dir && output, 'Expected input directory and new output file');
  const inputs = {};
  function read(name, expected) {
    const bytes = readFileSync(join(dir,name));
    inputs[name] = createHash('sha256').update(bytes).digest('hex');
    if (expected) assert.equal(inputs[name], expected, 'Frozen input changed');
    return JSON.parse(bytes);
  }
  const metadata = read('opendota.json','f0c19525362732fcf170e786543eb0ad88ed17d4f2d3e80d87711d94276f7d5a');
  const frozen = read('screen.json','3874359884c049be92849e1793d9a8a5a831f92eb9def35129fef81d7fbf2d96');
  const registry = read('registry.json');
  assert(registry.revisions.length && frozen.registrationAllowed === false);
  const meetingIds = new Set();
  const results = editions.map(policy => {
    const source = read(policy.edition+'.json');
    for (const [page,resource] of [[source.stages,'tournaments'],[source.meetings,'matches']]) {
      const url = new URL(page.url);
      assert.equal(url.origin, 'https://api.pandascore.co');
      assert.equal(url.pathname, '/dota2/'+resource);
      assert.equal(url.searchParams.get('filter[serie_id]'), policy.edition);
      assert.equal(url.searchParams.get('page'), '1');
      assert.match(page.rawSha256, /^[a-f0-9]{64}$/);
    }
    for (const m of source.meetings.rows) {
      assert(Number.isSafeInteger(m.id) && m.id > 0 && !meetingIds.has(m.id), 'Invalid or repeated meeting across editions');
      meetingIds.add(m.id);
    }
    return reviewEdition(source, policy, metadata.rows, frozen.editions.find(e => e.leagueId === policy.leagueId), registry.inventory);
  });
  const report = {format:'historical-bo3-additional-brackets-v1', inputs, completedBefore:SERIES_RELEASE_SCOPE.completedBefore,
    registryObservedAt:registry.observedAt, registryRevisions:registry.revisions, editions:results,
    independentlyVerifiedSeries:0, registrationAllowed:false};
  writeFileSync(output, JSON.stringify(report,null,2)+'\n', {flag:'wx'});
}
