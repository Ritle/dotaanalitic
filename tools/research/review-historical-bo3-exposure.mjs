import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {SERIES_RELEASE_SCOPE} from './series-release-scope.mjs';

const fields = ['duration', 'leagueid', 'match_id', 'series_id', 'series_type', 'start_time'];
const cutoff = Date.parse(SERIES_RELEASE_SCOPE.completedBefore);
const isId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value);
const isTimestamp = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;

export function reviewHistoricalBo3(snapshots, exposure, windows, {includeExcludedSeriesIds = false} = {}) {
  const leagues = new Map();
  const maps = new Set();
  const groups = new Map();
  for (const {format, source, leagues: ids, rows} of snapshots) {
    assert.equal(format, 'bo3-historical-map-metadata-v1');
    assert(Number.isSafeInteger(source.limit) && source.limit > rows.length, 'Truncated map metadata');
    for (const id of ids) {
      assert(isId(id) && !leagues.has(id), 'Invalid or repeated league ID');
      leagues.set(id, {leagueId: id, maps: 0, ungroupedMaps: 0, observedBo3: 0,
        excludedByExposure: 0, unresolved: 0, outsideMainWindow: 0, candidateSeriesIds: []});
      if (includeExcludedSeriesIds) leagues.get(id).excludedSeriesIds = [];
    }
    const batchLeagues = new Set(ids);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), fields, 'Unexpected map metadata columns');
      const league = String(row.leagueid);
      assert(batchLeagues.has(league) && isId(row.match_id) && !maps.has(row.match_id), 'Invalid or repeated map ID');
      maps.add(row.match_id);
      const entry = leagues.get(league);
      entry.maps++;
      if (!isId(row.series_id)) {
        entry.ungroupedMaps++;
        continue;
      }
      const group = groups.get(row.series_id) ?? [];
      group.push(row);
      groups.set(row.series_id, group);
    }
  }

  for (const [id, window] of Object.entries(windows)) {
    assert(leagues.has(id) && Number.isFinite(Date.parse(window.from)) &&
      Date.parse(window.from) < Date.parse(window.until), 'Invalid main-event window');
  }
  for (const [id, group] of groups) {
    if (!group.some(row => row.series_type === 1)) continue;
    const leagueIds = new Set(group.map(row => String(row.leagueid)));
    for (const leagueId of leagueIds) {
      const entry = leagues.get(leagueId);
      const window = windows[leagueId];
      const allStartsKnown = group.every(row => typeof row.start_time === 'string' && isTimestamp(row.start_time));
      const inWindow = row => Number(row.start_time) * 1000 >= Date.parse(window.from) &&
        Number(row.start_time) * 1000 < Date.parse(window.until);
      if (window && allStartsKnown && !group.some(inWindow)) {
        entry.outsideMainWindow++;
        continue;
      }
      entry.observedBo3++;
      if (exposure.openDotaSeriesIds.has(id) || group.some(row => exposure.mapIds.has(row.match_id))) {
        entry.excludedByExposure++;
        if (includeExcludedSeriesIds) entry.excludedSeriesIds.push(id);
        continue;
      }
      const plausible = leagueIds.size === 1 && group.length >= 2 && group.length <= 3 && allStartsKnown &&
        (!window || group.every(inWindow)) && group.every(row => row.series_type === 1 &&
          Number.isSafeInteger(row.duration) && row.duration > 0 &&
          (Number(row.start_time) + row.duration) * 1000 < cutoff);
      if (plausible) entry.candidateSeriesIds.push(id);
      else entry.unresolved++;
    }
  }

  const editions = [...leagues.values()].map(entry => ({...entry,
    window: windows[entry.leagueId] ?? null,
    candidateCount: entry.candidateSeriesIds.length,
    observedCandidateFraction: entry.observedBo3 ? entry.candidateSeriesIds.length / entry.observedBo3 : null,
  }));
  return {format: 'historical-bo3-exposure-review-v1', releaseScope: SERIES_RELEASE_SCOPE,
    metadataOnly: true, registrationAllowed: false, maps: maps.size,
    screenedCandidates: editions.reduce((sum, row) => sum + row.candidateCount, 0), editions};
}

async function main(specPath) {
  const spec = JSON.parse(await readFile(specPath, 'utf8'));
  assert.equal(spec.format, 'historical-bo3-exposure-input-v1');
  const base = resolve(dirname(specPath), '..');
  async function pinned({path, sha256}) {
    const bytes = await readFile(resolve(base, path));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, 'Input SHA-256 mismatch: ' + path);
    return JSON.parse(bytes);
  }

  const [snapshots, shared, prior] = await Promise.all([
    Promise.all(spec.metadata.map(pinned)), pinned(spec.sharedExposure), Promise.all(spec.priorExposure.map(pinned)),
  ]);
  assert.equal(shared.format, 'bo3-historical-exposure-ids-v1');
  const {inventory} = shared;
  const mapIds = new Set([...inventory.mapIds, ...prior.flatMap(row => row.mapIds)]);
  const openDotaSeriesIds = new Set(inventory.openDotaSeriesIds);
  const pandaScoreMeetingIds = new Set(inventory.pandaScoreMeetingIds);
  for (const document of prior) {
    for (const key of document.seriesKeys) {
      const [provider, id] = JSON.parse(key);
      assert(isId(id) && ['opendota', 'pandascore'].includes(provider), 'Invalid prior series key');
      (provider === 'opendota' ? openDotaSeriesIds : pandaScoreMeetingIds).add(id);
    }
  }
  const report = reviewHistoricalBo3(snapshots, {mapIds, openDotaSeriesIds}, spec.mainWindows);
  console.log(JSON.stringify({...report, inputs: spec, exposure: {
    observedAt: shared.observedAt, revisions: shared.revisions, mapIds: mapIds.size,
    openDotaSeriesIds: openDotaSeriesIds.size, pandaScoreMeetingIds: pandaScoreMeetingIds.size,
    pandaScoreAliasesChecked: false,
  }}, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(process.argv.length === 3, 'Usage: review-historical-bo3-exposure.mjs INPUT.json');
  await main(process.argv[2]);
}
