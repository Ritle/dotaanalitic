import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {sha} from './exposure-ledger-core.mjs';

export function reconcileHistorySeriesScope(candidate, projection, candidateSha256) {
  assert.equal(candidate.format, 'h2-historical-intake-screen-v1');
  assert.equal(projection.format, 'h2-historical-series-scope-projection-v1');
  assert.equal(projection.candidateSha256, candidateSha256, 'series_projection_not_bound_to_candidates');
  assert.equal(projection.labelsRequested, false);
  assert(Array.isArray(projection.rows) && projection.rows.length < 1000, 'series_projection_incomplete');
  const series = new Map(candidate.candidateSeries.map(s => [s.seriesId, s]));
  assert.equal(series.size, candidate.candidateSeries.length, 'duplicate_candidate_series');
  const ids = new Set(), bySeries = new Map();
  for (const row of projection.rows) {
    assert.deepEqual(Object.keys(row).sort(), ['league', 'map', 'series', 'series_type', 'start_time']);
    assert(series.has(row.series) && !ids.has(row.map), 'unexpected_series_or_duplicate_map');
    assert(typeof row.map === 'string' && /^[1-9]\d{0,18}$/.test(row.map) && Number.isSafeInteger(row.start_time));
    ids.add(row.map);
    const list = bySeries.get(row.series) ?? [];
    list.push(row);
    bySeries.set(row.series, list);
  }
  const kept = [], held = [];
  for (const selected of candidate.candidateSeries) {
    const observed = bySeries.get(selected.seriesId) ?? [];
    const exact = observed.length === selected.maps.length && selected.maps.every(map => observed.some(row =>
      row.map === map.mapId && row.league === selected.leagueId && row.start_time * 1000 === Date.parse(map.startedAt)));
    if (exact) kept.push(selected);
    else held.push({seriesId:selected.seriesId, leagueId:selected.leagueId, selectedMaps:selected.maps.length,
      observedMaps:observed.length, reason:'NATIVE_SERIES_METADATA_DIFFERS', observedMapIds:observed.map(row => row.map)});
  }
  return {format:'h2-historical-series-scope-review-v1', historicalWindow:candidate.historicalWindow,
    observedMaps:candidate.observedMaps, candidateSeries:kept, heldSeries:held,
    metadataMatchedMaps:kept.reduce((n, series) => n + series.maps.length, 0), metadataMatchedSeries:kept.length,
    labelsRequested:false, completeSeriesVerified:false, independenceEstablished:false, scoringPerformed:false};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [candidatePath, projectionPath, outputPath, ...extra] = process.argv.slice(2);
  assert(candidatePath && projectionPath && outputPath && !extra.length,
    'usage: reconcile-h2-history-series-scope CANDIDATES NATIVE_PROJECTION OUTPUT');
  const candidateBytes = await readFile(candidatePath), projectionBytes = await readFile(projectionPath);
  const candidateSha256 = sha(candidateBytes), projectionSha256 = sha(projectionBytes);
  const result = {...reconcileHistorySeriesScope(JSON.parse(candidateBytes), JSON.parse(projectionBytes), candidateSha256),
    inputs:{candidateSha256, projectionSha256}};
  const body = JSON.stringify(result, null, 2)+'\n';
  await writeFile(outputPath, body, {flag:'wx'});
  console.log(JSON.stringify({path:outputPath, sha256:sha(body), metadataMatchedMaps:result.metadataMatchedMaps,
    metadataMatchedSeries:result.metadataMatchedSeries, heldSeries:result.heldSeries}));
}
