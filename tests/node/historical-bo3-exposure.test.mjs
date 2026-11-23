import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewHistoricalBo3} from '../../tools/research/review-historical-bo3-exposure.mjs';
import {reviewHistoricalBo3Provenance, withEditionExposureHolds} from '../../tools/research/review-historical-bo3-provenance.mjs';
import {SERIES_RELEASE_SCOPE} from '../../tools/research/series-release-scope.mjs';

const cutoff = Date.parse(SERIES_RELEASE_SCOPE.completedBefore) / 1000;
const map = (matchId, seriesId, startTime, fields = {}) => ({
  duration: 1200, leagueid: 21, match_id: String(matchId), series_id: String(seriesId),
  series_type: 1, start_time: String(startTime), ...fields,
});
const snapshot = rows => ({format: 'bo3-historical-map-metadata-v1', source: {limit: 50}, leagues: ['21'], rows});
const exposure = {mapIds: new Set(['2']), openDotaSeriesIds: new Set(['12'])};

test('a single exposed map or series ID excludes the whole BO3', () => {
  const rows = [map(1, 11, cutoff - 4000), map(2, 11, cutoff - 2500),
    map(3, 12, cutoff - 4000), map(4, 12, cutoff - 2500),
    map(5, 13, cutoff - 4000), map(6, 13, cutoff - 2500)];
  const report = reviewHistoricalBo3([snapshot(rows)], exposure, {});
  assert.equal(report.editions[0].excludedByExposure, 2);
  assert.deepEqual(report.editions[0].candidateSeriesIds, ['13']);
  assert.equal(report.registrationAllowed, false);
});

test('rejects series finishing at or after cutoff, uncertain membership, and qualifiers', () => {
  const rows = [map(10, 20, cutoff - 4000), map(11, 20, cutoff - 1200),
    map(12, 21, cutoff - 4000), map(13, 21, cutoff + 1),
    map(14, 22, cutoff - 6000), map(15, 22, cutoff - 4400),
    map(16, 23, cutoff - 4000)];
  const iso = unix => new Date(unix * 1000).toISOString();
  const report = reviewHistoricalBo3([snapshot(rows)], exposure, {'21': {from: iso(cutoff - 4300), until: iso(cutoff + 3600)}});
  assert.equal(report.screenedCandidates, 0);
  assert.equal(report.editions[0].unresolved, 3);
  assert.equal(report.editions[0].outsideMainWindow, 1);
});

test('rejects duplicated map rows and unexpected columns', () => {
  const row = map(1, 11, cutoff - 4000);
  assert.throws(() => reviewHistoricalBo3([snapshot([row, row])], exposure, {}), /repeated map ID/);
  assert.throws(() => reviewHistoricalBo3([snapshot([{...row, radiant_win: true}])], exposure, {}), /Unexpected map metadata columns/);
});

test('attributes the union of exclusions to every matching revision', () => {
  const rows = [map(1, 11, cutoff - 4000), map(2, 11, cutoff - 2500),
    map(3, 12, cutoff - 4000), map(4, 12, cutoff - 2500),
    map(5, 13, cutoff - 4000), map(6, 13, cutoff - 2500)];
  const source = (name, mapIds, openDotaSeriesIds) => ({source: name, inventory: {mapIds, openDotaSeriesIds}});
  const inputs = [source('revision-a', ['2'], []), source('revision-b', ['3'], ['11'])];
  const report = reviewHistoricalBo3Provenance([snapshot(rows)], inputs, {});
  assert.deepEqual(report.editions[0].excludedSeries, [
    {seriesId: '11', sources: ['revision-a', 'revision-b']},
    {seriesId: '12', sources: ['revision-b']},
  ]);
  assert.deepEqual(report.editions[0].candidateSeriesIds, ['13']);
  assert.equal(report.registrationAllowed, false);
  assert.throws(() => reviewHistoricalBo3Provenance([snapshot(rows)], [source('bad', [2], [])], {}), /Invalid exposure inventory/);
});

test('holds metadata candidates for an edition with unknown exposure scope without changing prior exclusions', () => {
  const rows = [map(1, 11, cutoff - 4000), map(2, 11, cutoff - 2500),
    map(3, 12, cutoff - 4000), map(4, 12, cutoff - 2500)];
  const other = {...snapshot([map(5, 13, cutoff - 4000, {leagueid: 22}),
    map(6, 13, cutoff - 2500, {leagueid: 22})]), leagues: ['22']};
  const provenance = reviewHistoricalBo3Provenance([snapshot(rows), other],
    [{source: 'revision', inventory: {mapIds: ['1'], openDotaSeriesIds: []}}], {});
  const hold = {leagueId: '21', reason: 'PRIOR_RESULTS_PAGE_SCOPE_UNVERIFIED'};
  const report = withEditionExposureHolds(provenance, [hold]);
  assert.equal(report.metadataScreenedCandidates, 2);
  assert.equal(report.heldByEditionExposure, 1);
  assert.equal(report.screenedCandidates, 1);
  assert.deepEqual(report.editions[0].candidateSeriesIds, []);
  assert.equal(report.editions[0].observedCandidateFraction, 0);
  assert.deepEqual(report.editions[0].heldSeriesIds, ['12']);
  assert.deepEqual(report.editions[0].excludedSeries, [{seriesId: '11', sources: ['revision']}]);
  assert.deepEqual(report.editions[1].heldSeriesIds, []);
  assert.equal(report.registrationAllowed, false);
  assert.throws(() => withEditionExposureHolds(provenance, [hold, hold]), /Duplicate historical edition hold/);
  assert.throws(() => withEditionExposureHolds(provenance, [{...hold, leagueId: '99'}]), /unknown edition/);
});
