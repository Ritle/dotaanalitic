import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {freezeV1ReleaseInventory} from '../../packages/db/dist/v1-release-inventory.js';
import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';
import {seriesCandidateProbability} from '../../packages/prediction/dist/series/candidate.js';
import {member} from './bo5-development-baseline.mjs';
import {buildSeriesDevelopmentDataset} from './series-development-core.mjs';
import {evaluateDevelopment} from './series-development-evaluation.mjs';

const baselineFile = ['.tools/s3-09-bo5-development-23.json', 'bf1e1d69565756e659d150fdd6a07c6aa56593fd6c7c492c58b612a691330781'];
const expandedFile = ['.tools/s309-wallachia-replayed-inventory-profiles.json', 'a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function readPinned([path, digest]) {
  const bytes = readFileSync(path);
  assert.equal(sha(bytes), digest, path);
  return JSON.parse(bytes);
}

function summarize(rows) {
  const {n, correct, ties, accuracy, brier, logLoss} = forecastMetrics(rows.map(row => ({
    probability: row.seriesProbability, teamAWon: row.teamAWon
  })));
  return {n, correct, ties, accuracy, brier, logLoss};
}

// Match on series identity and team orientation before comparing either set of probabilities.
export function compare(original, expanded) {
  const byId = new Map(original.map(row => [row.id, row]));
  assert.equal(byId.size, original.length, 'duplicate baseline series');
  assert.equal(original.length, expanded.length, 'changed cohort size');
  const previous = [], current = [], gained = [], lost = [], unavailable = [];
  for (const row of expanded) {
    const old = byId.get(row.id);
    assert(old, 'unmatched series');
    byId.delete(row.id);
    for (const key of ['teamAId', 'teamBId', 'teamAWon', 'firstMap', 'start']) assert.equal(row[key], old[key], key);
    if (old.seriesProbability !== null && row.seriesProbability !== null) {
      previous.push(old);
      current.push(row);
    } else if (row.seriesProbability !== null) gained.push(row);
    else if (old.seriesProbability !== null) lost.push(old);
    else unavailable.push(row.id);
  }
  return {
    paired: {previous: summarize(previous), current: summarize(current),
      changedProbabilities: current.filter((row, i) => row.seriesProbability !== previous[i].seriesProbability).length,
      changedFavorites: current.filter((row, i) => Math.sign(row.seriesProbability - 0.5) !== Math.sign(previous[i].seriesProbability - 0.5)).length},
    gained: {ids: gained.map(row => row.id), metrics: summarize(gained)},
    lost: {ids: lost.map(row => row.id), metrics: summarize(lost)}, unavailable
  };
}

function run() {
  const baseline = readPinned(baselineFile);
  // Code and data references in the immutable baseline jointly identify the original experiment.
  for (const [path, expected] of Object.entries(baseline.codeSha256)) {
    assert.equal(sha(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')), expected, path);
  }
  const original = readPinned(baseline.inputs.inventory), expanded = readPinned(expandedFile);
  const corpus = readPinned(baseline.inputs.corpus), archive = readPinned(baseline.inputs.archive);
  const policy = readPinned(baseline.inputs.policy);
  const originalIds = new Set(original.source.candidates.map(map => map.matchId));
  const shared = expanded.source.candidates.filter(map => originalIds.has(map.matchId));
  assert.equal(originalIds.size, 2285);
  assert.equal(new Set(shared.map(map => map.matchId)).size, originalIds.size, 'missing baseline map');
  assert.equal(expanded.source.candidates.length, 2452);
  assert.equal(original.source.request.fromAt, expanded.source.request.fromAt);
  assert.equal(expanded.source.syntheticOnly, false);

  const groups = new Map(corpus.plans.flatMap(plan => plan.groups).map(group => [group.providerSeriesId, group]));
  const audits = new Map(corpus.audit.rows.map(row => [row.providerSeriesId, row]));
  const targets = archive.local.filter(row => row.fullSeries && row.firstMapFiveEach)
    .map(row => member(row, audits.get(row.seriesId), groups.get(row.seriesId)));
  const excluded = new Set(targets.flatMap(row => row.mapIds));
  assert.equal(excluded.size, baseline.excludedTargetMaps);
  assert.equal(targets.length, baseline.details.length);
  const originalMaps = new Map(original.source.candidates.map(map => [map.matchId, map]));
  for (const map of shared.filter(map => excluded.has(map.matchId))) {
    assert.deepEqual(map.players, originalMaps.get(map.matchId).players, 'target roster changed');
  }

  function score(inventory) {
    const dataset = buildSeriesDevelopmentDataset(inventory, {format:'series-membership-audit-v1', rows:targets}, corpus, excluded);
    const evaluation = evaluateDevelopment(dataset, policy.evaluation.bins).byFormat[5];
    const labels = new Map(dataset.labels.map(row => [row.seriesKey, row]));
    const details = dataset.rows.map(({seriesKey, status, reasons, result, input}) => {
      const {teamAWon, teamAId, teamBId} = labels.get(seriesKey);
      const probability = status === 'ready' ? eloLink(result.features.eloDifference) : null;
      assert(input && result, 'lost target lineup');
      assert(result.history.usedMatchIds.every(id => !excluded.has(id)), 'target history');
      return {id:seriesKey.slice('opendota:'.length), firstMap:input.firstMapId,
        start:new Date(Number(BigInt(input.cutoffAtUs) / 1000n)).toISOString(), teamAWon, teamAId, teamBId,
        status, reasons, minimumEarlierMaps:result.coverage.minimumPlayerMaps, playersMeetingMinimum:result.coverage.playersMeetingMinimum,
        earlierMapsUsed:result.history.usedMatchIds.length, mapProbability:probability,
        seriesProbability:probability === null ? null : seriesCandidateProbability(probability, 5)};
    });
    return {datasetFingerprint:dataset.fingerprint, identityRevision:dataset.identityRevision,
      inventory:dataset.summary, evaluation, details};
  }

  // This intermediate run isolates changes to existing records and identities from added map IDs.
  const {fingerprint, ...body} = expanded;
  const control = score(freezeV1ReleaseInventory({...body, source:{...body.source, candidates:shared},
    metadata:body.metadata.filter(map => originalIds.has(map.matchId))}));
  const full = score(expanded);
  return {format:'bo5-expanded-history-v1', purpose:'development_only', independent:false, deployable:false,
    baselineFile, expandedFile, originalIdentityRevision:baseline.identityRevision, recipe:baseline.recipe,
    historyAvailability:baseline.historyAvailability, lineupBasis:baseline.lineupBasis, excludedTargetMaps:excluded.size,
    comparison:compare(baseline.details, full.details), existingRecordsOnly:compare(baseline.details, control.details),
    addedMapsOnly:compare(control.details, full.details), control, full};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, ...extra] = process.argv.slice(2);
  assert(output && !extra.length, 'expected new output file');
  const report = run(), bytes = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(output, bytes, {flag:'wx'});
  console.log(JSON.stringify({sha256:sha(bytes), ...report.comparison}));
}
