import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERIES_RELEASE_SCOPE, seriesReleaseTimingIssue } from './series-release-scope.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));

try {
  const [path, sha256, ...extra] = process.argv.slice(2);
  assert(path && /^[a-f0-9]{64}$/.test(sha256 ?? '') && extra.length === 0,
    'Usage: review-series-release-corpus MEMBERSHIP.json SHA256');
  // The verifier binds map IDs, source terminal status and completion clocks. A digest alone is insufficient.
  execFileSync(process.execPath, ['tools/research/series-membership.mjs', 'verify', path, sha256],
    { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, windowsHide: true });
  const bytes = await readFile(resolve(repo, path));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, 'verified file changed');
  const saved = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const rows = saved.result.rows.map(row => ({
    providerSeriesId: row.providerSeriesId,
    bestOf: row.bestOf,
    verifiedSeriesStartAt: row.verifiedSeriesStartAt,
    completedAt: row.completedAt,
    issue: seriesReleaseTimingIssue(row),
  }));
  const report = {
    format: 'series-release-corpus-timing-review-v1',
    policy: SERIES_RELEASE_SCOPE,
    membershipSha256: sha256,
    rows,
    completedBeforeCutoff: rows.filter(row => row.issue === null).length,
    excludedAtOrAfterCutoff: rows.filter(row => row.issue === 'SERIES_AT_OR_AFTER_RELEASE_CUTOFF').length,
    excludedUnverified: rows.filter(row => row.issue === 'SERIES_COMPLETION_UNVERIFIED').length,
    independentSeries: 0,
    registrationAllowed: false,
    activationAllowed: false,
  };
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error('Series release corpus review failed:', error.status !== undefined || error.signal
    ? 'MEMBERSHIP_REPLAY_FAILED' : error.code ?? error.name);
  process.exitCode = 1;
}
