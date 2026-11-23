export const SERIES_RELEASE_SCOPE = Object.freeze({
  version: 'series-release-completed-history-v1',
  completedBefore: '2026-11-23T12:42:00.000Z',
});

const cutoff = Date.parse(SERIES_RELEASE_SCOPE.completedBefore);

function verifiedTimestamp(value) {
  const instant = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(instant) && new Date(instant).toISOString() === value ? instant : NaN;
}

/** Input must come from the replayed whole-series membership audit. */
export function seriesReleaseTimingIssue(row) {
  if (row.seriesLabelReady !== true || row.membershipStatus !== 'verified_from_archived_source' ||
      !Array.isArray(row.mapIds) || row.mapIds.length === 0) {
    return 'SERIES_COMPLETION_UNVERIFIED';
  }
  const start = verifiedTimestamp(row.verifiedSeriesStartAt);
  const end = verifiedTimestamp(row.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 'SERIES_COMPLETION_UNVERIFIED';
  if (start >= cutoff || end >= cutoff) return 'SERIES_AT_OR_AFTER_RELEASE_CUTOFF';
  return null;
}
