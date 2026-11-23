import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SERIES_RELEASE_SCOPE, seriesReleaseTimingIssue } from '../../tools/research/series-release-scope.mjs';

const completed = {
  seriesLabelReady: true,
  membershipStatus: 'verified_from_archived_source',
  mapIds: ['100', '101'],
  verifiedSeriesStartAt: '2026-11-23T10:00:00.000Z',
  completedAt: '2026-11-23T12:41:59.999Z',
};

test('checks both ends of the entire series against the permanent release cutoff', () => {
  assert.equal(SERIES_RELEASE_SCOPE.completedBefore, '2026-11-23T12:42:00.000Z');
  assert.equal(seriesReleaseTimingIssue(completed), null);
  for (const completedAt of ['2026-11-23T12:42:00.000Z', '2026-11-23T12:42:00.001Z']) {
    assert.equal(seriesReleaseTimingIssue({ ...completed, completedAt }), 'SERIES_AT_OR_AFTER_RELEASE_CUTOFF');
  }
});

test('a future series stays excluded after completion and retrospective import', () => {
  for (const bestOf of [1, 3, 5]) {
    assert.equal(seriesReleaseTimingIssue({
      ...completed, bestOf,
      verifiedSeriesStartAt: '2026-12-02T10:00:00.000Z',
      completedAt: '2026-12-02T12:00:00.000Z',
      fetchedAt: '2026-12-20T12:00:00.000Z',
      completedBefore: '2027-01-01T00:00:00.000Z',
    }), 'SERIES_AT_OR_AFTER_RELEASE_CUTOFF');
  }
});

test('unknown or inconsistent completion and missing membership stay excluded', () => {
  for (const patch of [
    { completedAt: null },
    { completedAt: 'invalid' },
    { completedAt: completed.verifiedSeriesStartAt },
    { verifiedSeriesStartAt: null },
    { seriesLabelReady: false },
    { membershipStatus: 'unavailable' },
    { mapIds: [] },
  ]) {
    assert.equal(seriesReleaseTimingIssue({ ...completed, ...patch }), 'SERIES_COMPLETION_UNVERIFIED');
  }
});
