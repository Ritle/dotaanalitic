import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {sha} from './exposure-ledger-core.mjs';

const id = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
const tiers = new Set(['professional', 'premium']);

export function screenHistoryIntake(capture, inventories) {
  assert.equal(capture.format, 'h2-historical-metadata-intake-v1');
  const from = Date.parse(capture.fromExclusive), until = Date.parse(capture.untilExclusive);
  assert(from < until && until <= Date.parse(capture.fetchedAt), 'historical_window_invalid');
  assert(Array.isArray(capture.rows) && capture.rows.length < 10001, 'historical_capture_incomplete');
  assert(Array.isArray(inventories) && inventories.length > 0, 'exclusion_inventory_required');
  const excludedMaps = new Set(), excludedSeries = new Set();
  for (const inventory of inventories) {
    for (const [field, ids] of [['mapIds', excludedMaps], ['openDotaSeriesIds', excludedSeries]]) {
      assert(Array.isArray(inventory[field]) && inventory[field].every(id), 'exclusion_ids_invalid');
      for (const value of inventory[field]) ids.add(value);
    }
  }
  const seen = new Set(), groups = new Map(), leagues = new Map();
  for (const row of capture.rows) {
    assert.deepEqual(Object.keys(row).sort(), ['league', 'map', 'name', 'series', 'start_time', 'tier']);
    assert(id(row.map) && id(row.league) && !seen.has(row.map), 'map_id_invalid_or_duplicate');
    assert(typeof row.name === 'string' && tiers.has(row.tier), 'league_metadata_invalid');
    assert(Number.isSafeInteger(row.start_time) && row.start_time * 1000 > from &&
      row.start_time * 1000 < until, 'map_outside_historical_window');
    seen.add(row.map);
    const league = leagues.get(row.league) ?? {id:row.league, name:row.name, providerTier:row.tier, maps:0,
      excludedMaps:0, incompleteSeriesMaps:0, candidateMaps:0, candidateSeries:0};
    assert(league.name === row.name && league.providerTier === row.tier, 'league_metadata_conflict');
    leagues.set(row.league, league);
    league.maps++;
    if (row.series === null || row.series === '0') {
      if (excludedMaps.has(row.map)) league.excludedMaps++;
      else league.incompleteSeriesMaps++;
      continue;
    }
    assert(id(row.series), 'series_id_invalid');
    const group = groups.get(row.series) ?? [];
    group.push(row);
    groups.set(row.series, group);
  }
  const candidateSeries = [];
  for (const [seriesId, rows] of groups) {
    const excluded = excludedSeries.has(seriesId) || rows.some(row => excludedMaps.has(row.map));
    const conflict = rows.some(row => row.league !== rows[0].league);
    if (excluded || conflict) {
      for (const row of rows) leagues.get(row.league)[excluded ? 'excludedMaps' : 'incompleteSeriesMaps']++;
      continue;
    }
    const league = leagues.get(rows[0].league);
    league.candidateMaps += rows.length;
    league.candidateSeries++;
    candidateSeries.push({seriesId, leagueId:league.id, maps:rows.map(row => ({
      mapId:row.map, startedAt:new Date(row.start_time * 1000).toISOString(),
    }))});
  }
  return {format:'h2-historical-intake-screen-v1', historicalWindow:{
    fromExclusive:capture.fromExclusive, untilExclusive:capture.untilExclusive,
  }, observedMaps:seen.size, leagues:[...leagues.values()], candidateSeries,
  labelsRequested:false, completeSeriesVerified:false, independenceEstablished:false, scoringPerformed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [capturePath, archivePath, registryPath, outputPath, ...supplementPaths] = process.argv.slice(2);
  assert(capturePath && archivePath && registryPath && outputPath,
    'usage: screen-h2-history-intake CAPTURE PRIOR_UNION CURRENT_REGISTRY OUTPUT [SUPPLEMENT ...]');
  const bytes = await Promise.all([capturePath, archivePath, registryPath, ...supplementPaths].map(path => readFile(path)));
  const [capture, prior, registry, ...supplements] = bytes.map(value => JSON.parse(value));
  const report = {...screenHistoryIntake(capture,[prior,registry.inventory,...supplements]), inputs:{
    metadataSha256:sha(bytes[0]), priorUnionSha256:sha(bytes[1]), registrySha256:sha(bytes[2]),
    ...(supplements.length ? {supplementSha256:bytes.slice(3).map(sha)} : {}),
  }};
  const body = JSON.stringify(report,null,2)+'\n';
  await writeFile(outputPath,body,{flag:'wx'});
  console.log(JSON.stringify({path:outputPath,sha256:sha(body),observedMaps:report.observedMaps,leagues:report.leagues}));
}
