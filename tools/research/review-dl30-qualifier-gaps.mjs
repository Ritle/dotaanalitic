// Offline, edition-specific membership review. Training and collection never read this report directly.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {compareQualifierGrid} from '../../apps/api/dist/modules/upcoming/qualifier-bracket-check.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const revisions = {
  brackets:'6fee12bb140951153d2f36ee9a3ecde432ae52dc481b294ff36d48a29ba66bc3',
  clocks:'33ce2971de62273b0604ab5a4969162ddecb9b9e4322a297aebac3986326ae28',
  details:'6fdb38ec1c5f3978a4e1d3f24bc194d33cb222735d790e0919b0c2014fe2dc88',
};
async function pinned(path, digest) {
  const bytes = await readFile(path);
  assert.equal(sha(bytes), digest);
  return JSON.parse(bytes);
}
const [bracketsPath, clocksPath, detailsPath] = process.argv.slice(2);
const brackets = await pinned(bracketsPath, revisions.brackets);
const clocks = await pinned(clocksPath, revisions.clocks);
const details = await pinned(detailsPath, revisions.details);
const previous = JSON.parse(execFileSync(process.execPath, [
  fileURLToPath(new URL('./replay-dl30-regional-qualifiers.mjs', import.meta.url)), bracketsPath,
], {encoding:'utf8'}));
const known = new Map(previous.regions.flatMap(r => r.verifiedMaps.map(id => [id, r.stageId])));
const maps = JSON.parse(brackets.openDota.rawBody);
const names = new Map(JSON.parse(brackets.directory.raw).filter(t => t.team_id && t.name).map(t => [String(t.team_id), t.name]));
const byMap = new Map(brackets.valve.series.flatMap(s => (s.match_ids ?? []).map(id => [id, s])));
const normalize = name => name.trim().toLowerCase();
const seenGames = new Set(), seenMaps = new Set();
const fixtures = [];
const anchors = new Map();
const regionalOwners = new Map();
const linkKey = (stage, panda, native) => [stage,panda,native].join('/');

for (const stage of brackets.stages) {
  const inPeriod = seconds => Date.parse(stage.begin_at) <= seconds * 1000 && seconds * 1000 < Date.parse(stage.end_at);
  const old = brackets.meetings[stage.id].data;
  const pages = clocks.pages.filter(p => p.path === '/tournaments/'+stage.id+'/matches?sort=id&per_page=100&page=1');
  assert.equal(pages.length, 1);
  const [page] = pages;
  assert.equal(sha(page.raw), page.sha256);
  const meetings = JSON.parse(page.raw);
  assert.equal(meetings.length, Number(page.total));
  assert.deepEqual(meetings.map(m => String(m.id)), old.map(m => m.id));
  const grid = compareQualifierGrid('20359', old, brackets.valve.series.filter(s => inPeriod(s.start_time)), names);
  const previousIssues = new Map(grid.issues.flatMap(issue => issue.seriesIds.map(id => [id, issue.reason])));
  for (const meeting of meetings.filter(m => m.status === 'finished' && !m.forfeit)) {
    assert.equal(meeting.tournament_id, stage.id);
    const opponents = meeting.opponents.map(o => o.opponent);
    assert.equal(new Set(opponents.map(o => o.id)).size, 2);
    const played = meeting.games.filter(g => g.status === 'finished' && !g.forfeit).sort((a,b) => a.position-b.position);
    assert.deepEqual(played.map(g=>String(g.id)), old.find(m=>m.id===String(meeting.id)).games
      .filter(g=>g.status==='finished'&&!g.forfeit).sort((a,b)=>a.position-b.position).map(g=>g.id));
    const fixture = {stageId:stage.id, meetingId:meeting.id, teams:opponents.map(o=>o.name), games:[]};
    for (const game of played) {
      const start = Date.parse(game.begin_at)/1000, end = Date.parse(game.end_at)/1000;
      assert(start < end && Number.isInteger(game.length) && game.length > 0);
      assert.equal(game.match_id, meeting.id);
      assert(!seenGames.has(game.id)); seenGames.add(game.id);
      // Search the entire league before applying the regional window or checking names.
      const candidates = maps.filter(m => m.duration === game.length && m.start_time < end && start < m.start_time + m.duration);
      assert.equal(candidates.length, 1, 'Expected one exact duration with overlapping play intervals for game '+game.id);
      const [m] = candidates, id = String(m.match_id);
      assert(inPeriod(m.start_time) && !seenMaps.has(id));
      seenMaps.add(id);
      assert.equal(typeof m.radiant_win,'boolean');
      assert.equal(game.winner?.type,'Team');
      const winner = opponents.find(o=>o.id===game.winner.id), loser = opponents.find(o=>o.id!==game.winner.id);
      assert(winner && loser);
      const sides = m.radiant_win ? [winner,loser] : [loser,winner];
      const nativeIds = [m.radiant_team_id,m.dire_team_id].map(n=>n ? String(n) : null);
      const links = sides.map((o,i)=>({panda:o.id, pandaName:o.name, native:nativeIds[i], nativeName:names.get(nativeIds[i])??null}));
      const anchored = links.some(l=>l.nativeName && normalize(l.nativeName)===normalize(l.pandaName));
      for (const [i,l] of links.entries()) {
        assert(!l.nativeName || normalize(l.nativeName)!==normalize(links[1-i].pandaName));
      }
      const series = byMap.get(id);
      const checked = Boolean(series && String(m.series_id)===series.series_id && nativeIds.every(Boolean) &&
        nativeIds[0]!==nativeIds[1] && nativeIds.includes(series.team_id_1) &&
        nativeIds.includes(series.team_id_2) && series.team_id_1!==series.team_id_2);
      const priorStage = known.get(id);
      if (priorStage!==undefined) assert.equal(priorStage,stage.id);
      const row = {gameId:game.id,position:game.position,mapId:id,seriesId:series?.series_id??null,startedAt:new Date(m.start_time*1000).toISOString(),
        duration:m.duration,links,anchored,checked,previouslyReviewed:priorStage!==undefined,
        previousIssue:series ? previousIssues.get(series.series_id)??null : 'missing_valve_series'};
      fixture.games.push(row);
      if (checked && anchored) for (const link of links) {
        const ownerKey = stage.id+'/'+link.native;
        if (regionalOwners.has(ownerKey)) assert.equal(regionalOwners.get(ownerKey),link.panda);
        regionalOwners.set(ownerKey,link.panda);
        const key = linkKey(stage.id,link.panda,link.native);
        if (!anchors.has(key)) anchors.set(key,new Set());
        anchors.get(key).add(meeting.id);
      }
    }
    for (const result of meeting.results) {
      assert.equal(played.filter(g=>g.winner.id===result.team_id).length,result.score);
    }
    assert(fixture.games.every((g,i,a)=>i===0 || (a[i-1].startedAt<g.startedAt && a[i-1].position<g.position)));
    fixtures.push(fixture);
  }
}

// When both names differ, each side must already be linked in a different fixture with an independently named opponent.
for (const fixture of fixtures) for (const game of fixture.games) {
  const witnesses = game.links.map(l=>[...(anchors.get(linkKey(fixture.stageId,l.panda,l.native))??[])].filter(id=>id!==fixture.meetingId));
  game.otherMeetings = witnesses;
  game.reviewed = game.checked && (game.anchored || witnesses.every(ids=>ids.length>0));
  if (game.previouslyReviewed) assert(game.reviewed);
}
const all = fixtures.flatMap(f=>f.games);
assert.equal(known.size,86);
assert.equal(all.filter(g=>g.previouslyReviewed).length,known.size);
const gaps = fixtures.filter(f=>f.games.some(g=>!g.previouslyReviewed));
assert(gaps.every(f=>f.games.every(g=>!g.previouslyReviewed)));
const blocked = all.filter(g=>!g.reviewed);
assert.deepEqual(blocked.map(g=>g.mapId).sort(), details.rows.map(r=>r.id).sort());
for (const row of details.rows) {
  const valve = JSON.parse(row.valve.raw), od = row.openDota.fields, s = row.stratz.fields;
  const game = blocked.find(g=>g.mapId===row.id);
  assert.equal(valve.match_id,row.id); assert.equal(String(s.id),row.id); assert.equal(od.match_id,row.id);
  assert.equal(valve.tourney.league_id,20359); assert.equal(s.leagueId,20359); assert.equal(od.leagueid,'20359');
  assert.equal(valve.duration,game.duration); assert.equal(s.durationSeconds,game.duration);
  assert(!valve.tourney.radiant_team_id && !od.radiant_team_id && !od.series_id && !game.seriesId && s.radiantTeamId<0);
  assert.equal(String(valve.tourney.dire_team_id),game.links[1].native);
  assert.equal(String(s.direTeamId),od.dire_team_id); assert.equal(od.dire_team_id,game.links[1].native);
}
const regions = previous.regions.map(r=>{
  const missing = gaps.filter(f=>f.stageId===r.stageId).flatMap(f=>f.games);
  return {stageId:r.stageId, previous:r.verifiedMaps.length, gaps:missing.length, added:missing.filter(g=>g.reviewed).length,
    blocked:missing.filter(g=>!g.reviewed).map(g=>g.mapId)};
});
assert.deepEqual(regions.map(r=>[r.gaps,r.added]),[[15,15],[15,15],[2,2],[24,24],[21,19]]);
console.log(JSON.stringify({format:'dl30-qualifier-gap-review-v1',revisions,regions,fixtures:gaps},null,2));
