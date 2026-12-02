import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const [gridPath, detailsPath, archivePath, output, ...extras] = process.argv.slice(2);
assert(gridPath && detailsPath && archivePath && output && !extras.length,
  'Expected Valve grid, OpenDota receipt, local archive and new output path');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = await Promise.all([gridPath, detailsPath, archivePath].map(path => readFile(path)));
const [grid, receipt, archive] = bytes.map(value => JSON.parse(value));
assert.equal(grid.info.league_id, 20208);
assert.equal(sha(receipt.body), receipt.sha256);
const maps = new Map(JSON.parse(receipt.body).rows.map(map => [map.id, map]));
const names = new Map(archive.teams.map(team => [team.opendota_team_id, team.name]));
const aliases = new Map([['1w Team', '1win'], ['Aurora', 'Aurora Gaming']]);
const normalize = name => (aliases.get(name) ?? name).trim().toLowerCase();
const nodes = groups => groups.flatMap(group => [...(group.nodes ?? []), ...nodes(group.node_groups ?? [])]);
const seriesNodes = nodes(grid.node_groups).filter(node => node.series_id);
const bySeries = new Map(seriesNodes.map(node => [node.series_id, node]));
assert.equal(bySeries.size, seriesNodes.length);
const history = Map.groupBy(archive.history, row => row.account);
const same = (left, right) => left.length === right.length && left.toSorted().join('|') === right.toSorted().join('|');
const selected = grid.series_infos.filter(series => series.series_type === 1);
const seenSchedules = new Set();
assert.equal(selected.length, 33);
const rows = selected.map(series => {
  const teams = [series.team_id_1, series.team_id_2].map(id => names.get(String(id)));
  assert(teams.every(Boolean));
  const node = bySeries.get(series.series_id);
  assert(node.is_completed && node.has_started);
  assert(same(series.match_ids, node.matches.map(map => map.match_id)));
  const first = maps.get(series.match_ids[0]);
  assert(first?.league === '20208' && first.start_time === series.start_time);
  const start = new Date(first.start_time * 1000).toISOString();
  const firstMap = first.id;
  const validatedMaps = node.matches.filter(game => {
    const map = maps.get(game.match_id);
    if (!map) return false;
    assert(map.league === '20208' && (map.series === null || map.series === String(series.series_id)) &&
      same([map.radiant, map.dire], [String(series.team_id_1), String(series.team_id_2)]) && map.duration === game.duration &&
      String(game.winning_team_id) === (map.win ? map.radiant : map.dire));
    return true;
  }).length;
  const candidates = archive.schedules.filter(({ row, recorded_at, source_fetched_at }) =>
    row.seriesBestOf === 3 && row.status === 'not_started' && source_fetched_at <= recorded_at && recorded_at < start &&
    same(row.opponents.map(team => normalize(team.name)), teams.map(normalize)) &&
    Math.abs(Date.parse(row.scheduledAt) - Date.parse(start)) <= 4 * 3_600_000);
  const ids = new Set(candidates.map(({ row }) => row.providerMatchId));
  const schedule = ids.size === 1 ? candidates.at(-1) : undefined;
  const id = schedule?.row.providerMatchId ?? null;
  if (id) {
    assert(!seenSchedules.has(id), 'Provider meeting matched more than once');
    seenSchedules.add(id);
  }
  const sides = (schedule?.row.opponents ?? []).map(team => {
    const roster = archive.rosters.findLast(r => r.cache_key === 'tournament:' + schedule.row.tournament.providerTournamentId &&
      r.recorded_at < start && r.source_fetched_at <= r.recorded_at && r.row.providerTeamId === team.providerTeamId);
    const binding = archive.catalogue.findLast(b => b.recorded_at < start && b.provider_team_id === team.providerTeamId);
    const players = binding?.players ?? [];
    const accounts = players.map(p => p.accountId);
    const verifiedFive = Boolean(binding?.usable && players.length === 5 && new Set(accounts).size === 5 &&
      players.every(p => p.identityStatus === 'verified' && /^[1-9]\d*$/.test(p.accountId ?? '')));
    const rosterMatched = verifiedFive && Boolean(roster && same(roster.row.players.map(p => p.providerPlayerId),
      players.map(p => p.providerPlayerId)));
    const template = verifiedFive && archive.manualRoles.findLast(t => t.team_id === binding.team_id &&
      t.confirmed_at < start && same(t.lineup.map(p => p.playerId), players.map(p => p.playerId)));
    const auto = verifiedFive && archive.autoRoles.findLast(a => a.binding_id === binding.id && a.recorded_at < start &&
      start < a.expires_at && same(a.account_ids, accounts));
    const historyN = rosterMatched ? Math.min(...accounts.map(account =>
      new Set((history.get(account) ?? []).filter(h => h.available_at < start).map(h => h.map)).size)) : null;
    return { team: team.name, rosterAt: roster?.recorded_at ?? null, rosterObservationId: roster?.id ?? null,
      savedFiveAt: verifiedFive ? binding.recorded_at : null, savedFiveId: verifiedFive ? binding.id : null,
      rosterMatched, roles: template ? 'owner' : auto ? 'auto' : null, minimumLocalProMaps: historyN };
  });
  const data = !schedule ? 'schedule_unknown' :
    sides.some(side => !side.rosterAt) ? 'roster_unknown' :
    sides.some(side => !side.rosterMatched) ? 'accounts_unconfirmed' :
    sides.some(side => !side.minimumLocalProMaps) ? 'history_unknown' : 'lineups_and_history';
  assert(same([series.team_id_1, series.team_id_2], [node.team_id_1, node.team_id_2]));
  const score = node.team_id_1 === series.team_id_1 ? [node.team_1_wins, node.team_2_wins] : [node.team_2_wins, node.team_1_wins];
  const mapWins = [series.team_id_1, series.team_id_2].map(team => node.matches.filter(g => g.winning_team_id === team).length);
  assert.equal(Math.max(...score), 2);
  return { seriesId: String(series.series_id), teams, firstMap, start, id, scheduleAt: schedule?.recorded_at ?? null, sides, data,
    scheduleObservation: schedule ? schedule.k + '/' + schedule.id : null,
    savedPreparation: archive.prepare.some(p => p.provider_match_id === id && p.created_at < start),
    savedAttempt: archive.attempts.some(a => a.provider_match_id === id && a.checked_at < start),
    savedResult: archive.results.some(r => r.provider_match_id === id && r.state === 'verified'),
    maps: node.matches.length, validatedMaps, result: score, mapWins };
}).sort((a, b) => a.start.localeCompare(b.start) || a.seriesId.localeCompare(b.seriesId));
const counts = Object.fromEntries([...Map.groupBy(rows, r => r.data)].map(([key, group]) => [key, group.length]));
const report = { format: 'blast-ix-bo3-readiness-v1', inputsSha256: bytes.map(sha), counts, rows };
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(counts);
