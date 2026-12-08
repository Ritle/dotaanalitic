import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned} from './research-inputs.mjs';

const inputs = {
  schedule: 'f03e3abd129ef92aed858514581d26dbd0f62ee54e05b32808136bcc3298b18d',
  grid: '45101b4bf9061b6868de543586692231339194b769293b885ea631ef54444c82',
  ledger: '7c8ea1541d797b96950fc4260327343d01f6f536626e76aa143f87db22893b7d',
  previous: '2495d74f7dc22a81ceea82470e558ca47ef3308dc47fdf76297e12be17a1f223',
};
function only(items, label) {
  assert.equal(items.length, 1, label);
  return items[0];
}
const pair = m => [m.radiant_team_id, m.dire_team_id].sort();
const start = m => Number(m.start_time);
const end = m => start(m) + m.duration;
const seconds = iso => Date.parse(iso) / 1000;
const overlaps = (m,g) => start(m) < seconds(g.endAt) && end(m) > seconds(g.beginAt);
const utc = s => new Date(s * 1000).toISOString();

// Anchor each opponent to a stable native team ID using different earlier BO1s.
export function witness(fixture, maps, pandaId) {
  assert.equal(fixture.format, 1);
  assert(fixture.status === 'finished' && fixture.forfeit === false && fixture.opponents.some(o => o.id === pandaId));
  const other = only(fixture.opponents.filter(o => o.id !== pandaId), 'Witness opponent');
  const game = only(fixture.games, 'Witness game');
  const hit = only(maps.filter(m => m.series_type === 0 && overlaps(m, game) &&
    [m.radiant_name, m.dire_name].includes(other.name)), 'Ambiguous or missing BO1 witness');
  assert.notEqual(hit.radiant_name, hit.dire_name);
  const nativeTeamId = other.name === hit.radiant_name ? hit.dire_team_id : hit.radiant_team_id;
  return {meetingId: String(fixture.id), opponent: other.name, mapId: hit.match_id, nativeTeamId};
}

export function resolve(fixture, nativePair, maps, grid) {
  assert(fixture.format === 3 && fixture.forfeit === false && fixture.status === 'finished');
  const games = fixture.games.filter(g => g.status === 'finished' && !g.forfeit).sort((a,b) => a.position-b.position);
  assert([2,3].includes(games.length) && games.length === fixture.games.length);
  assert(games.every((g,i) => g.position === i+1 && seconds(g.beginAt) < seconds(g.endAt)));
  assert.equal(new Set(nativePair).size, 2);
  const orderedPair = [...nativePair].sort();
  const matching = maps.filter(m => m.series_type === 1 && pair(m).every((id,i) => id === orderedPair[i]));
  const seriesId = only([...new Set(matching.map(m => m.series_id))], 'Opponents do not identify a unique BO3 in this edition');
  const group = maps.filter(m => m.series_id === seriesId).sort((a,b) => start(a)-start(b));
  assert.equal(matching.length, group.length);
  assert.equal(group.length, games.length);
  const ids = group.map(m => m.match_id);
  const node = only(grid.nodes.filter(n => n.seriesId === seriesId || n.maps.some(id => ids.includes(id))), 'Valve node');
  const info = only(grid.infos.filter(n => n.seriesId === seriesId || n.maps.some(id => ids.includes(id))), 'Valve series');
  assert(node.started && node.completed && node.type === 2 && info.type === 1);
  for (const entry of [node, info]) {
    assert.equal(entry.seriesId, seriesId);
    assert.deepEqual(entry.maps, ids);
  }
  const positions = group.map((m,i) => {
    const g = games[i];
    assert(m.duration > 0 && (!i || end(group[i-1]) <= start(m)));
    assert(g.nativeId === null || String(g.nativeId) === m.match_id);
    return {position: g.position, mapId: m.match_id, nativeStart: utc(start(m)), nativeEnd: utc(end(m)),
      providerStart: g.beginAt, providerEnd: g.endAt, intervalsOverlap: overlaps(m,g),
      intervalGapSeconds: Math.max(0, seconds(g.beginAt)-end(m), start(m)-seconds(g.endAt))};
  });
  assert(positions.some(p => p.intervalsOverlap), 'No shared time evidence');
  return {seriesId, nodeId: node.nodeId, positions};
}

async function main([sourcePath, gridPath, ledgerPath, output, ...extra]) {
  assert(output && !extra.length, 'Expected schedule, grid, exclusion ledger and new output path');
  const [source, archive, ledger, previous] = await Promise.all([pinned(sourcePath, inputs.schedule),
    pinned(gridPath, inputs.grid), pinned(ledgerPath, inputs.ledger),
    pinned('docs/evidence/s3-09-bo3-2022-review.json', inputs.previous)]);
  const league = 13994;
  const edition = only(source.base.sources.filter(e => e.source.leagueId === String(league)), 'Edition').source;
  assert.equal(edition.edition, '4435');
  const fixtures = edition.meetings.rows;
  assert.equal(fixtures.length, edition.meetings.total);
  const native = archive.metadata.rows.filter(m => m.leagueid === league);
  const teams = source.teams.rows.filter(t => t.leagueid === league);
  assert.deepEqual(native.map(m => m.match_id).sort(), teams.map(t => t.match_id).sort());
  const maps = native.map(m => ({...m, ...only(teams.filter(t => t.match_id === m.match_id), 'Map team receipt')}));
  const valve = only(archive.grids.filter(g => new URL(g.url).searchParams.get('league_id') === String(league)), 'Valve edition');
  const target = only(fixtures.filter(f => f.id === 624711 && f.stage === 7664), 'Target play-in');
  const bindings = target.opponents.map(o => {
    const controls = fixtures.filter(f => f.format === 1 && f.status === 'finished' && !f.forfeit &&
      f.games.length === 1 && seconds(f.endAt) < seconds(target.beginAt) && f.opponents.some(p => p.id === o.id));
    // Both names match directly in the Spirit–Tundra control. The SEA label differs across providers:
    // use every completed BO1 with that PandaScore team, including the three distinct opponents.
    const witnesses = (o.id === 1669 ? controls.filter(f => f.id === 624443) : controls).map(f => witness(f,maps,o.id));
    const nativeTeamId = only([...new Set(witnesses.map(w => w.nativeTeamId))], 'Inconsistent team witnesses');
    return {pandaTeamId: String(o.id), name: o.name, nativeTeamId, witnesses};
  });
  const bound = resolve(target, bindings.map(b => b.nativeTeamId), maps, valve.grid);
  const matches = only(previous.editions.filter(e => e.leagueId === String(league)), 'Prior edition').matches;
  const bo3 = fixtures.filter(f => f.format === 3 && f.status === 'finished' && !f.forfeit);
  assert.deepEqual(bo3.map(f => String(f.id)).sort(), matches.map(r => r.meetingId).sort());
  const old = only(matches.filter(r => r.meetingId === String(target.id)), 'Earlier review');
  assert(old.status === 'time_unresolved' && old.candidates.length === 0);
  assert(matches.filter(r => r !== old).every(r => r.candidates.length === 1 && !r.candidates.includes(bound.seriesId)));
  const inventory = ledger.inventory;
  const directSeriesHit = inventory.openDotaSeriesIds.includes(bound.seriesId);
  const directMapHits = bound.positions.map(p => p.mapId).filter(id => inventory.mapIds.includes(id));
  assert(directSeriesHit && directMapHits.length === bound.positions.length);
  const report = {format: 's3-09-dubai-2022-playin-v1', inputs, leagueId: String(league), edition: edition.edition,
    meetingId: String(target.id), stage: target.stage, previousStatus: old.status, mapsReviewed: maps.length,
    nodesReviewed: valve.grid.nodes.length, valveReceipt: valve.rawSha256, bindings, ...bound,
    directSeriesHit, directMapHits, denominator: matches.length,
    originalCandidates: matches.filter(r => r.status === 'schedule_bound').map(r => r.meetingId),
    previouslySeen: matches.filter(r => r.status === 'previously_seen').map(r => r.meetingId),
    independentlyAdmitted: 0, registrationPerformed: false};
  await writeFile(output, JSON.stringify(report,null,2)+'\n', {flag:'wx'});
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
