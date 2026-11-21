import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { sha } from '../../tools/research/exposure-ledger-core.mjs';
import { reviewSeriesRegistration } from '../../tools/research/review-series-registration.mjs';

const root = new URL('../../', import.meta.url);
const file = path => readFile(new URL(path, root));
const audit = JSON.parse(await file('docs/evidence/s3-09-bo3-esl-scope-recheck.json'));
const pinned = async ref => {
  const bytes = await file(ref.path);
  assert.equal(sha(bytes), ref.sha256);
  return JSON.parse(bytes);
};

test('all pages of both leagues reconcile with the targeted edition and date queries', async () => {
  const parent = await pinned(audit.parent);
  assert.equal(audit.queries.length, parent.receipts.length);
  for (const [i, q] of audit.queries.entries()) {
    const old = parent.receipts[q.matchingParentProjection];
    assert.equal(q.matchingParentProjection, i);
    assert.equal(q.url, old.url);
    assert.equal(q.total, old.rows.length);
    assert.equal(q.httpStatus, 200);
    assert.equal(q.hasNextPage, false);
    assert(q.fetchedAt > old.fetchedAt && q.fetchedAt <= audit.asOf);
    if (q.total === 0) assert.equal(q.sha256, old.sha256);
  }
  for (const [league, total, control] of [['4125',221,'dreamleague-29-2026'],['4114',216,'esl-one-birmingham-2026']]) {
    const pages = audit.pages.filter(p => new URL(p.url).pathname === '/leagues/' + league + '/series');
    assert.equal(pages.length, Math.ceil(total / 100));
    for (const [i,p] of pages.entries()) {
      assert.equal(p.httpStatus, 200);
      assert.equal(p.total, total);
      assert.equal(p.page, i+1);
      assert.equal(p.hasNextPage, i+1 < pages.length);
      assert.equal(p.editions.length, Math.min(100, total-100*i));
      assert.equal(new URL(p.url).searchParams.get('sort'), 'id');
    }
    const rows = pages.flatMap(p => p.editions);
    assert.equal(new Set(rows.map(([id]) => id)).size, total);
    assert(rows.some(([,slug]) => slug === control));
    assert(rows.every(([id,,begin], i) => Date.parse(begin) < Date.parse('2026-12-01T00:00:00Z') &&
      (i === 0 || BigInt(id) > BigInt(rows[i-1][0]))));
    const matches = rows.filter(([,slug]) => /(?:^|-)(?:30|31|2027|munich)(?:-|$)/.test(slug));
    const expected = league === '4125' ? parent.receipts[0].rows.map(r => r.id) : [];
    assert.deepEqual(matches.map(([id]) => id).sort(), expected.sort());
    assert(matches.every(([,slug]) => slug.includes('qualifier')));
  }
  assert.equal(audit.asOf, audit.pages.at(-1).fetchedAt);
});

test('the pinned direct Elo plan reproduces the four registration blockers and the capacity shortfall', async () => {
  const plan = await pinned(audit.plan), policy = JSON.parse(await file('tools/research/series-validation-policy.json'));
  const run = () => reviewSeriesRegistration(plan, policy, audit.asOf);
  if (process.version !== 'v22.15.0' || process.platform !== 'win32' || process.arch !== 'x64') {
    await assert.rejects(run(), /direct Elo replay requires/);
    return;
  }
  const result = await run();
  const { registrationIssues: issues, scopeReady, collectionAllowed, reviewBefore, plannedBo3, capacity } = result;
  assert.deepEqual({issues, scopeReady, collectionAllowed, reviewBefore, plannedBo3, capacity}, audit.gate);
  assert.equal(plannedBo3.minimumEligible - plannedBo3.total, 10);
  assert.equal(capacity.extraPlannedToTarget, 35);
  assert.equal(plannedBo3.fromVerifiedEditions, 0);
});
