import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {reviewHistoricalBo3} from './review-historical-bo3-exposure.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fields = ['mapIds', 'openDotaSeriesIds'];

export function reviewHistoricalBo3Provenance(snapshots, sources, windows) {
  const union = {mapIds: new Set(), openDotaSeriesIds: new Set()};
  const byEdition = new Map();
  assert(sources.length && new Set(sources.map(row => row.source)).size === sources.length, 'Duplicate or empty exposure sources');
  for (const {source, inventory} of sources) {
    const keys = Object.fromEntries(fields.map(field => {
      assert(Array.isArray(inventory[field]) && inventory[field].every(id => typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id)),
        'Invalid exposure inventory: ' + field);
      return [field, new Set(inventory[field])];
    }));
    for (const field of fields) for (const id of keys[field]) union[field].add(id);
    const {editions} = reviewHistoricalBo3(snapshots, keys, windows, {includeExcludedSeriesIds: true});
    for (const {leagueId, excludedSeriesIds} of editions) {
      const attribution = byEdition.get(leagueId) ?? new Map();
      for (const seriesId of excludedSeriesIds) {
        const matches = attribution.get(seriesId) ?? [];
        matches.push(source);
        attribution.set(seriesId, matches);
      }
      byEdition.set(leagueId, attribution);
    }
  }
  const result = reviewHistoricalBo3(snapshots, union, windows);
  return {...result, format: 'historical-bo3-provenance-review-v1', editions: result.editions.map(edition => {
    const attribution = byEdition.get(edition.leagueId);
    assert.equal(attribution.size, edition.excludedByExposure, 'Unattributed exclusion');
    return {...edition, excludedSeries: [...attribution].map(([seriesId, sources]) => ({seriesId, sources}))};
  })};
}

export function withEditionExposureHolds(report, holds) {
  const byEdition = new Map(holds.map(hold => [hold.leagueId, hold]));
  assert.equal(byEdition.size, holds.length, 'Duplicate historical edition hold');
  const editionIds = new Set(report.editions.map(edition => edition.leagueId));
  assert(holds.every(hold => editionIds.has(hold.leagueId)), 'Historical edition hold refers to an unknown edition');
  const editions = report.editions.map(edition => {
    const exposureHold = byEdition.get(edition.leagueId) ?? null;
    const heldSeriesIds = exposureHold ? edition.candidateSeriesIds : [];
    const candidateSeriesIds = exposureHold ? [] : edition.candidateSeriesIds;
    return {...edition, exposureHold, heldSeriesIds, metadataCandidateCount: edition.candidateCount,
      candidateSeriesIds, candidateCount: candidateSeriesIds.length,
      observedCandidateFraction: edition.observedBo3 ? candidateSeriesIds.length / edition.observedBo3 : null};
  });
  return {...report, editions,
    metadataScreenedCandidates: report.screenedCandidates,
    heldByEditionExposure: editions.reduce((sum, edition) => sum + edition.heldSeriesIds.length, 0),
    screenedCandidates: editions.reduce((sum, edition) => sum + edition.candidateCount, 0)};
}

function registrySources({format, revisions}) {
  assert.equal(format, 'series-exposure-revisions-v1');
  assert(Array.isArray(revisions) && revisions.length <= 128, 'Invalid registry revisions');
  return revisions.map(({sha256, snapshotText}) => {
    assert.equal(sha(snapshotText), sha256, 'Registry revision SHA-256 mismatch');
    const {format, producer, inputs, inventory} = JSON.parse(snapshotText);
    assert.equal(format, 'research-exposure-snapshot-v1');
    return {source: sha256, producer, inputs, inventory};
  });
}

async function main(specPath) {
  const spec = JSON.parse(await readFile(specPath, 'utf8'));
  assert.equal(spec.format, 'historical-bo3-provenance-input-v1');
  const root = resolve(dirname(specPath), '..');
  async function pin({path, sha256}) {
    const bytes = await readFile(resolve(root, path));
    assert.equal(sha(bytes), sha256, 'Input SHA-256 mismatch: ' + path);
    return JSON.parse(bytes);
  }
  const [snapshots, registry, prior, catalog] = await Promise.all([
    Promise.all(spec.metadata.map(pin)), pin(spec.registry), Promise.all(spec.priorExposure.map(pin)), pin(spec.catalog),
  ]);
  const sources = registrySources(registry);
  for (const [i, {mapIds, seriesKeys}] of prior.entries()) {
    const openDotaSeriesIds = [];
    for (const key of seriesKeys) {
      const [provider, id] = JSON.parse(key);
      if (provider === 'opendota') openDotaSeriesIds.push(id);
    }
    sources.push({source: spec.priorExposure[i].path, producer: 'prior-exposure-report',
      inputs: {report: spec.priorExposure[i].sha256}, inventory: {mapIds, openDotaSeriesIds}});
  }
  const result = reviewHistoricalBo3Provenance(snapshots, sources, spec.mainWindows);
  const names = new Map(catalog.map(row => [String(row.leagueid), row.name.trim()]));
  const newlyScanned = new Set(snapshots.at(-1).leagues);
  const editions = result.editions.map(row => ({...row, name: names.get(row.leagueId) ?? null,
    screen: newlyScanned.has(row.leagueId) ? 'expanded_discovery' : 'previous_screen'}));
  let report = {...result, editions, inputs: spec, observedAt: registry.observedAt,
    exposureSources: sources.map(({source, producer, inputs}) => ({source, producer, inputs})),
    pandaScoreAliasesChecked: false};
  if (spec.editionExposureHolds) {
    const {format, holds} = await pin(spec.editionExposureHolds);
    assert.equal(format, 'historical-bo3-edition-exposure-holds-v1');
    for (const hold of holds) {
      assert.equal(hold.reason, 'PRIOR_RESULTS_PAGE_SCOPE_UNVERIFIED');
      assert(URL.canParse(hold.documentedUrl) && new URL(hold.documentedUrl).protocol === 'https:',
        'Invalid documented results page');
      assert(hold.sources.length > 0, 'Missing historical edition hold evidence');
      const evidence = await Promise.all(hold.sources.map(pin));
      assert(evidence.every(document => JSON.stringify(document).includes(hold.documentedUrl)),
        'Recorded results page is absent from hold evidence');
    }
    report = withEditionExposureHolds(report, holds);
  }
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(process.argv.length === 3, 'Usage: review-historical-bo3-provenance.mjs INPUT.json');
  await main(process.argv[2]);
}
