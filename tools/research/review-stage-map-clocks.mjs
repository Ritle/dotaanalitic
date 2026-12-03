import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const unique = values => new Set(values).size === values.length;
const id = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const pair = values => values.length === 2 && values.every(id) && unique(values);

// Historical team IDs only. A map's winner identifies its side after the match.
export function reviewClocks(stage, fixtures, clocks, published) {
  const {meetings, series, maps, leagueId} = stage;
  assert.equal(published.leagueId, leagueId);
  const indexed = (rows, key) => {
    const index = new Map(rows.map(row => [String(row[key]), row]));
    assert.equal(index.size, rows.length, 'Duplicate source ID');
    return index;
  };
  const schedule = indexed(fixtures, 'id');
  const protocols = indexed(maps, 'id');
  const details = indexed(clocks, 'id');
  indexed(series, 'id');
  indexed(meetings, 'id');
  assert(unique(series.flatMap(s => s.maps)), 'Repeated Valve map');
  for (const clock of clocks) {
    const p = protocols.get(clock.id);
    assert(p && clock.league === leagueId && p.radiant === clock.radiant && p.dire === clock.dire &&
      pair([p.radiant, p.dire]) && Number.isSafeInteger(clock.seconds) && clock.seconds > 0 &&
      typeof clock.radiantWin === 'boolean', 'Invalid protocol or league');
  }
  const matches = [], unresolved = [];
  const usedSeries = new Set(), usedGames = new Set();
  for (const meeting of meetings) {
    const f = schedule.get(meeting.id);
    assert(f && String(f.tournament_id) === stage.stage.id && f.status === 'finished' && f.forfeit === false &&
      f.begin_at === meeting.startedAt && f.opponents.every(o => o.type === 'Team'), 'Fixture scope changed');
    const sides = f.opponents.map(o => String(o.opponent.id));
    assert.deepEqual(sides, meeting.teams);
    assert(pair(sides));
    const games = f.games.filter(g => g.status === 'finished' && g.forfeit === false).sort((a,b) => a.position-b.position);
    assert(games.length === meeting.gameCount);
    for (const g of games) {
      assert(Number.isSafeInteger(g.id) && g.id > 0 && !usedGames.has(g.id) && String(g.match_id) === meeting.id, 'Duplicate or foreign game');
      usedGames.add(g.id);
    }
    if (games.length < 2 || !games.every((g,i) => g.position === i+1 && Number.isSafeInteger(g.length) &&
      g.length > 0 && g.winner?.type === 'Team' && sides.includes(String(g.winner.id)))) {
      unresolved.push({meeting:meeting.id, reason:'incomplete_game_data'});
      continue;
    }
    const candidates = series.filter(s => pair(s.teams) && s.maps.length === games.length &&
      Math.abs(Date.parse(s.startedAt)-Date.parse(f.begin_at)) <= 90*60_000 &&
      s.maps.every((mid,i) => !details.has(mid) || details.get(mid).seconds === games[i].length));
    if (candidates.length !== 1 || !candidates[0].maps.every(mid => details.has(mid))) {
      unresolved.push({meeting:meeting.id, reason:candidates.length > 1 ? 'ambiguous_clocks' : 'no_exact_series'});
      continue;
    }
    const [s] = candidates;
    assert(!usedSeries.has(s.id), 'Valve series reused by another meeting');
    usedSeries.add(s.id);
    const native = s.maps.map((mid,i) => {
      const m = details.get(mid);
      assert(s.teams.includes(m.radiant) && s.teams.includes(m.dire), 'Foreign team in series');
      const winnerFirst = String(games[i].winner.id) === sides[0];
      return winnerFirst === m.radiantWin ? [m.radiant,m.dire] : [m.dire,m.radiant];
    });
    assert(native.every(n => n[0] === native[0][0]), 'Winner orientation conflict');
    matches.push({meeting:meeting.id, series:s.id, teams:sides, native:native[0], maps:s.maps});
  }
  const teams = new Map(), reverse = new Map();
  for (const m of matches) {
    m.teams.forEach((panda,i) => {
      const native = m.native[i];
      const previous = published.teams[panda];
      assert(!previous || previous.externalTeamId === native, 'Published ID conflict');
      assert(!Object.entries(published.teams).some(([p,t]) => p !== panda && t.externalTeamId === native), 'Published reverse ID conflict');
      const t = teams.get(panda) ?? {native, opponents:new Set(), meetings:[], maps:[]};
      assert(t.native === native && (!reverse.has(native) || reverse.get(native) === panda), 'Conflicting stage assignment');
      reverse.set(native,panda);
      t.opponents.add(m.teams[1-i]);
      t.meetings.push(m.meeting);
      t.maps.push(...m.maps);
      teams.set(panda,t);
    });
  }
  const repeated = [...teams].filter(([,t]) => t.opponents.size >= 2).map(([panda,t]) => ({
    panda, native:t.native, opponents:t.opponents.size, meetings:t.meetings, maps:t.maps
  }));
  return {matches, unresolved, repeated};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const files = process.argv.slice(2);
  assert(files.length === 3, 'Usage: review-stage-map-clocks.mjs STAGE.json PANDASCORE-MEETINGS.json MAP-CLOCKS.json');
  const bytes = await Promise.all(files.map(file => readFile(file)));
  const [stage, fixtures, clocks] = bytes.map(b => JSON.parse(b));
  const registry = JSON.parse(await readFile(new URL('../../apps/api/src/modules/upcoming/reviewed-stage-organizations.json',import.meta.url)));
  const digests = bytes.map(b => createHash('sha256').update(b).digest('hex'));
  const published = registry[stage.stage.id];
  assert.equal(published.evidenceSha256, digests[0], 'Stage evidence changed');
  console.log(JSON.stringify({sha256:digests, ...reviewClocks(stage,fixtures,clocks,published)},null,2));
}
