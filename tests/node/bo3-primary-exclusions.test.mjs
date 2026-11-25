import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { verifyPages } from '../../tools/research/review-bo3-primary-exclusions.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const row = {
  match_id: '123', series_id: '11', leagueid: '77', tier: 'test', lobby_type: 1,
  start_time: 1, duration: 10, slots: [[0, '1'], [128, null]]
};
const fields = Object.keys(row).sort();
function receipt(rows, sql) {
  const content = JSON.stringify({
    command: 'SELECT', err: null, fields: fields.map(name => ({ name })), rows, rowCount: rows.length
  });
  return { content, payloadSha256: sha(content), sql, fetchedAt: '2020-01-01T00:00:00Z' };
}

function fixture(rows = [row], otherPages = [], changePack = page => page) {
  const page = receipt(rows, 'synthetic query');
  const bytes = Buffer.from(JSON.stringify(page));
  const pack = gzipSync(JSON.stringify({ pages: [changePack(page), ...otherPages] }));
  const source = {
    sha256: sha(bytes), developmentPackSha256: sha(pack), family: 'bo3-gap-pages',
    path: '.tools/bo3-gap-pages/' + sha(page.sql) + '.json', fetchedAt: page.fetchedAt,
    payloadSha256: page.payloadSha256, fields
  };
  const target = { seriesId: '11', mapIds: ['123'], leagueId: '77' };
  const claim = { ...target, sources: [{ fileIndex: 0, observedMapIds: ['123'] }],
    referencedMapsObserved: ['123'], referencedMapsNotInThesePages: [] };
  const references = { targets: [target], registryRevision: 'frozen',
    sourceFiles: [{ path: source.path, sha256: source.sha256, seriesIds: ['11'] }] };
  const pc2 = { referencesSha256: 'ccd4ae1eb3f926918a8d118ef2e4aeeb955428165bae75cdeb06adaeb0771801',
    missingOrMismatched: [], exclusionsRetained: true, series: [claim], sourceFiles: [source] };
  const edition = { leagueId: '77', candidateSeriesIds: ['13'], candidateCount: 1, screen: 'previous_screen',
    excludedSeries: [{ seriesId: '11', sources: ['frozen'] }] };
  const screening = { registrationAllowed: false, editions: [edition] };
  const objects = new Map([[sha(bytes), bytes], [sha(pack), pack]]);
  return { source, edition, claim, objects, run: () => verifyPages(references, pc2, screening, id => objects.get(id)) };
}

test('checks membership and detects a different candidate even on a page outside the original manifest', () => {
  const unrelated = receipt([{ ...row, match_id: '125', series_id: '13' }], 'another query');
  const report = fixture([row], [unrelated]).run();
  assert.deepEqual(report.candidateOrHeldSeriesSeenInPacks, ['13']);
  assert.equal(report.distinctTargetMaps, 1);
  assert.equal(report.packedPageCount, 2);
  assert.equal(report.registrationAllowed, false);
});
test('rejects altered bytes and a development pack with a different receipt time', () => {
  const data = fixture();
  data.objects.set(data.source.sha256, Buffer.from('changed'));
  assert.throws(data.run, /SHA-256 mismatch/);
  assert.throws(fixture([row], [], page => ({ ...page, fetchedAt: 'another time' })).run, /receipt differs/);
});
test('rejects a winner column or unexpected nested slot data even with valid digests', () => {
  assert.throws(fixture([{ ...row, winner: true }]).run, assert.AssertionError);
  assert.throws(fixture([{ ...row, slots: [[0, '1', 'extra']] }]).run, /slot projection/);
});
test('rejects wrong league, series, duplicate maps and incomplete observations', () => {
  assert.throws(fixture([{ ...row, leagueid: '78' }]).run, /league mismatch/);
  assert.throws(fixture([{ ...row, series_id: '99' }]).run, /another series/);
  assert.throws(fixture([row, row]).run, /Page map mismatch/);
  assert.throws(fixture([]).run, /Page series mismatch/);
});
test('requires an exclusion in the frozen revision and verifies the file index', () => {
  const data = fixture();
  data.edition.excludedSeries[0].sources = ['different'];
  assert.throws(data.run, /frozen exclusions/);
  const changed = fixture();
  changed.claim.sources[0].fileIndex = 1;
  assert.throws(changed.run, assert.AssertionError);
});
