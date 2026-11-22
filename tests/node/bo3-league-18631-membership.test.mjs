import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {pinned} from '../../tools/research/bo3-history-queue-details.mjs';

const report = JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-league-18631-membership.json', import.meta.url)));
const readRef = ref => pinned(ref.path, ref.sha256);

test('all residual league 18631 maps remain individually excluded and have no positive native series ID', async () => {
  const previous = await readRef(report.previous);
  assert.deepEqual(report.inventory, previous.inventory);
  const [inventory, archive] = await Promise.all([readRef(report.inventory), readRef(report.archive)]);
  const pages = await readRef(archive.pages);
  const byMap = new Map(pages.flatMap(p => JSON.parse(p.body).rows.map(r => [r.map, r.league])));
  const unresolved = previous.links.filter(r => r.status !== 'confirmed');
  const targets = unresolved.filter(r => byMap.get(r.map) === report.leagueId).map(r => r.map).sort();
  assert.equal(report.leagueId, '18631');
  assert.equal(targets.length, 35);
  const s = report.summary;
  assert.equal(s.targetCount, targets.length);
  assert.equal(s.totalUnresolved, unresolved.length);
  assert.equal(s.otherUnresolved, unresolved.length - targets.length);
  assert.equal(s.unresolvedInLeague, targets.length);
  const source = report.sources.targets;
  const url = new URL(source.url);
  assert.equal(url.origin + url.pathname, 'https://api.opendota.com/api/explorer');
  assert.equal(url.searchParams.get('sql'), 'SELECT match_id::text AS map, leagueid::text AS league, series_id::text AS series, series_type AS type FROM matches WHERE leagueid=18631 AND match_id IN (' + targets.join(',') + ') ORDER BY match_id LIMIT 36');
  const result = JSON.parse(source.body);
  assert.equal(result.err, null);
  assert.equal(result.rowCount, targets.length);
  assert.deepEqual(result.rows.map(r => r.map).sort(), targets);
  assert(result.rows.every(r => r.series === '0' && r.type === 0 && r.league === report.leagueId && inventory.mapIds.includes(r.map)));
  assert.equal(s.confirmedSeriesLinks, 0);
  assert.equal(s.newExclusionKeys, 0);
  assert.equal(report.registrationAllowed, false);
});

test('both providers identify the same control map, outside the investigated set', () => {
  const {sources, summary} = report;
  for (const source of Object.values(sources)) {
    assert.equal(sha(source.body), source.sha256);
    assert(Date.parse(source.fetchedAt) <= Date.parse(report.asOf));
  }
  assert.equal(sources.valve.url, 'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=18631&delay_seconds=0');
  const valve = JSON.parse(sources.valve.body);
  assert.equal(String(valve.info.league_id), report.leagueId);
  assert.deepEqual(valve.node_groups, []);
  assert.deepEqual(valve.series_infos.map(s => [String(s.series_id), s.match_ids.map(String)]),
    [[summary.control.series, [summary.control.map]]]);
  const targets = JSON.parse(sources.targets.body).rows.map(r => r.map).sort();
  assert(!targets.includes(summary.control.map));
  const controlUrl = new URL(sources.league.url);
  assert.equal(controlUrl.origin + controlUrl.pathname, 'https://api.opendota.com/api/explorer');
  const targetFilter = 'match_id IN (' + targets.join(',') + ')';
  const controlFilter = 'match_id=' + summary.control.map;
  assert.equal(controlUrl.searchParams.get('sql'),
    'SELECT count(*)::int AS maps, count(*) FILTER (WHERE series_id>0)::int AS with_series, count(DISTINCT series_id) FILTER (WHERE series_id>0)::int AS distinct_series, ' +
    'count(*) FILTER (WHERE ' + targetFilter + ')::int AS targets, min(start_time) FILTER (WHERE ' + targetFilter + ') AS first_target, max(start_time) FILTER (WHERE ' + targetFilter + ') AS last_target, ' +
    '(max(series_id) FILTER (WHERE ' + controlFilter + '))::text AS control_series, count(*) FILTER (WHERE ' + controlFilter + ')::int AS control_rows FROM matches WHERE leagueid=18631');
  const result = JSON.parse(sources.league.body);
  assert.equal(result.err, null);
  assert.equal(result.rows.length, 1);
  const [league] = result.rows;
  assert.equal(league.maps, 91);
  assert.equal(league.targets, targets.length);
  assert.equal(league.control_rows, 1);
  assert.equal(league.with_series, 1);
  assert.equal(league.distinct_series, 1);
  assert.equal(league.control_series, summary.control.series);
  assert.equal(new Date(league.first_target * 1000).toISOString(), summary.firstTarget);
  assert.equal(new Date(league.last_target * 1000).toISOString(), summary.lastTarget);
});
